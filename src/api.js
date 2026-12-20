export const ECU_METHODS = [
    'Connect', 'Disconnect', 'SuppressBroadcastMessages', 'QueryInformation',
    'IncreaseCommunicationSpeed', 'DecreaseCommunicationSpeed', 'UnlockECU',
    'ProbeKernel', 'EnableProgrammingMode', 'ReadMemory', 'WriteMemory', 'ExecuteMemory', 'ResetECU'
]
export const UDS_METHODS = [
    'Request', 'DiagnosticSessionControl', 'ECUReset', 'ClearDiagnosticInformation',
    'ReadDTCInformation', 'ReadDataByIdentifier', 'ReadMemoryByAddress',
    'ReadScalingDataByIdentifier', 'SecurityAccessRequestSeed', 'SecurityAccessSendKey',
    'CommunicationControl', 'Authentication', 'ReadDataByPeriodicIdentifier',
    'DynamicallyDefineDataIdentifier', 'TesterPresent', 'AccessTimingParameter',
    'SecuredDataTransmission', 'ControlDTCSetting', 'ResponseOnEvent', 'LinkControl',
    'WriteDataByIdentifier', 'InputOutputControlByIdentifier', 'RoutineControl',
    'GetFlashBlockMap', 'GetFlashLayout', 'QueueEraseFlashBlock', 'RequestDownload', 'RequestUpload',
    'TransferData', 'RequestTransferExit', 'RequestFileTransfer', 'WriteMemoryByAddress',
    'UsesLZ4Compression', 'MaximumBlockLength'
]
export const toHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
export function fromHex(text) {
    if (typeof text !== 'string' || text.length % 2 || /[^0-9a-f]/i.test(text)) throw new Error('Invalid hex response')
    return Uint8Array.from(text.match(/../g) || [], value => parseInt(value, 16))
}
export class APIError extends Error {
    constructor(message, { httpStatus = 0, ...result } = {}) {
        super(message)
        this.name = 'APIError'
        Object.assign(this, result, { httpStatus })
        this.timeout = result.errorCode === 2 || result.status === 'Timeout' || httpStatus === 504
    }
}
export function binaryBytes(data) {
    if (typeof data === 'string') return fromHex(data)
    if (data instanceof Uint8Array) return data
    if (data instanceof ArrayBuffer) return new Uint8Array(data)
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    if (Array.isArray(data) && data.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return Uint8Array.from(data)
    throw new Error('Expected binary byte data')
}
export function kernelWriteChunks(image, address) {
    const size = 2042, count = Math.floor(image.length / size)
    const offsets = image.length % size ? [count * size] : []
    for (let i = count - 1; i >= 0; --i) offsets.push(i * size)
    return offsets.map(offset => ({ address: address + offset, data: image.subarray(offset, offset + size) }))
}
const byteFields = new Set(['data', 'payload', 'parameters', 'key', 'nodeIdentification',
    'definition', 'controlState', 'optionRecord', 'eventWindow'])
function encode(method, params) {
    const out = { ...params }
    for (const [key, value] of Object.entries(out)) {
        if (typeof value === 'bigint') out[key] = value.toString()
        else if (value instanceof ArrayBuffer) out[key] = toHex(new Uint8Array(value))
        else if (ArrayBuffer.isView(value) || Array.isArray(value)) {
            out[key] = key === 'identifiers' && method === 'ReadDataByIdentifier'
                ? Array.from(value) : byteFields.has(key) || key === 'identifiers' ? toHex(value) : Array.from(value)
        }
    }
    return out
}

/** Owns one device session. Instantiate, await .ready, then use .ecu/.uds.
 * Calls serialize on the instance; a stale/evicted session is never reopened
 * during a transfer. No protocol operation is retried implicitly.
 */
export default class ECUFlasherAPI {
    constructor({ baseURL = '', type = 'E78', baudRate = 500000, txId = 0x7E0,
        rxId = 0x7E8, extended = false, responseTimeoutMs = 1000,
        responsePendingTimeoutMs = 10000, requestTimeoutMs = 120000,
        fetchImpl = globalThis.fetch, mode = 'stock', shadowPassword, kernelSize, kernelAddress, bamBookE = false, bamAutobaud = false } = {}) {
        this.baseURL = baseURL.replace(/\/$/, '')
        this.options = { type, baudRate, txId, rxId, extended, responseTimeoutMs, responsePendingTimeoutMs,
            ...(mode === 'stock' ? {} : { mode, shadowPassword, kernelSize, kernelAddress, ...(bamBookE ? { bamBookE } : {}), ...(bamAutobaud ? { bamAutobaud } : {}) }) }
        this.requestTimeoutMs = requestTimeoutMs
        // Window.fetch requires its Window receiver when called as a method.
        this.fetch = fetchImpl.bind(globalThis)
        this.instanceId = null
        this._queue = Promise.resolve()
        this._closing = false
        this.closed = false
        for (const [family, methods] of [['ecu', ECU_METHODS], ['uds', UDS_METHODS]]) {
            this[family] = Object.freeze(Object.fromEntries(methods.map(method =>
                [method, (params = {}) => this.call(family, method, params)])))
        }
        this.ready = this.Open()
    }
    async _request(path, params, method = 'POST', binary = false, responseField = null) {
        let response
        try {
            response = await this.fetch(this.baseURL + path, {
                method, cache: 'no-store', signal: AbortSignal.timeout(this.requestTimeoutMs),
                ...(method === 'POST' ? { headers: { 'Content-Type': binary ? 'application/octet-stream' : 'application/json', ...(responseField ? { Accept: 'application/octet-stream' } : {}) }, body: binary ? params : JSON.stringify(params) } : {})
            })
        } catch (cause) {
            throw new APIError(`ECU API request failed: ${cause.message}`, { cause })
        }
        const contentType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
        if (response.ok && contentType === 'application/octet-stream') {
            if (!responseField) throw new APIError('Unexpected binary response', { httpStatus: response.status })
            let bytes
            try { bytes = new Uint8Array(await response.arrayBuffer()) }
            catch { throw new APIError('ECU API returned an incomplete binary response', { httpStatus: response.status }) }
            return { instanceId: this.instanceId, ok: true, ...(responseField === 'data'
                ? { errorCode: 0, function: 'ReadMemory' }
                : { status: 'Ok', negativeResponseCode: 0 }), [responseField]: bytes }
        }
        let result
        try { result = await response.json() }
        catch { throw new APIError('ECU API returned an invalid JSON response', { httpStatus: response.status }) }
        if (!response.ok || result.ok === false) {
            const reason = result.error || (result.status ? `${result.status}${result.negativeResponseCode
                ? ` (NRC 0x${result.negativeResponseCode.toString(16).padStart(2, '0')})` : ''}` : `ECU error ${result.errorCode ?? response.status}`)
            throw new APIError(result.stage ? `${result.stage}: ${reason}` : reason, { ...result, httpStatus: response.status })
        }
        if (typeof result.payload === 'string') result.payload = fromHex(result.payload)
        if (typeof result.data === 'string') result.data = fromHex(result.data)
        return result
    }
    Open() {
        if (this.closed || this._closing) return Promise.reject(new Error('Session is closed'))
        this._openPromise ??= this._request('/api/open', this.options).then(result => {
            if (!result.instanceId) throw new Error('ECU API did not return an instance ID')
            this.instanceId = result.instanceId
            return result
        })
        return this._openPromise
    }
    _enqueue(operation) {
        const pending = this._queue.then(operation)
        this._queue = pending.catch(() => {})
        return pending
    }
    call(family, method, params = {}) {
        if (this._closing || this.closed) return Promise.reject(new Error('Session is closed'))
        const methods = family === 'ecu' ? ECU_METHODS : family === 'uds' ? UDS_METHODS : []
        if (!methods.includes(method)) return Promise.reject(new Error('Unknown API function'))
        return this._enqueue(async () => {
            await this.ready
            if (!this.instanceId) throw new Error('Session is unavailable; create a new ECUFlasherAPI instance')
            try {
                const path = `/api/instances/${encodeURIComponent(this.instanceId)}/${family}/${method}`
                const responseField = family === 'uds' && !['GetFlashBlockMap', 'GetFlashLayout', 'UsesLZ4Compression', 'MaximumBlockLength'].includes(method)
                    ? 'payload' : family === 'ecu' && method === 'ReadMemory' ? 'data' : null
                if ((family === 'ecu' && method === 'WriteMemory' || family === 'uds' && method === 'TransferData') && params.data != null) {
                    const data = binaryBytes(params.data)
                    const query = new URLSearchParams(family === 'ecu'
                        ? { address: String(params.address), ...(params.length == null ? {} : { length: String(params.length) }) }
                        : { blockSequenceCounter: String(params.blockSequenceCounter) })
                    return await this._request(`${path}?${query}`, data, 'POST', true, responseField)
                }
                return await this._request(path, encode(method, params), 'POST', false, responseField)
            } catch (error) {
                if (error.httpStatus === 404) this.instanceId = null
                const service = error.requestService ? `, service 0x${error.requestService.toString(16).padStart(2, '0')}` : ''
                const nrc = error.negativeResponseCode && !error.message.includes('NRC')
                    ? `, NRC 0x${error.negativeResponseCode.toString(16).padStart(2, '0')}` : ''
                error.message = `${family}.${method}: ${error.message}${service}${nrc}`
                throw error
            }
        })
    }
    /** One raw HTTP body for a complete changed block. WiCAN feeds the next
     * chunk immediately after the kernel's enqueue acknowledgment, and waits
     * for physical writes only at TransferExit. Never retry this whole request
     * automatically: a lost HTTP response is not an erase/program retry signal.
     */
    FlashBlock({ blockId, address, data }) {
        if (this._closing || this.closed) return Promise.reject(new Error('Session is closed'))
        return this._enqueue(async () => {
            await this.ready
            if (!this.instanceId) throw new Error('Session is unavailable; create a new ECUFlasherAPI instance')
            const bytes = binaryBytes(data)
            const query = new URLSearchParams({ blockId: String(blockId), address: String(address), length: String(bytes.byteLength) })
            try {
                return await this._request(`/api/instances/${encodeURIComponent(this.instanceId)}/flash/block?${query}`, bytes, 'POST', true)
            } catch (error) {
                if (error.httpStatus === 404) this.instanceId = null
                throw error
            }
        })
    }
    // Stream the stock loader's chunks in write order so the device only
    // needs a single RAM chunk buffered, even for a large kernel.
    LoadStockKernel({ address, data }) {
        if (this._closing || this.closed) return Promise.reject(new Error('Session is closed'))
        const bytes = binaryBytes(data)
        const body = new Uint8Array(bytes.length)
        let offset = 0
        for (const chunk of kernelWriteChunks(bytes, address)) {
            body.set(chunk.data, offset)
            offset += chunk.data.length
        }
        return this._enqueue(async () => {
            await this.ready
            if (!this.instanceId) throw new Error('Session is unavailable; create a new ECUFlasherAPI instance')
            const query = new URLSearchParams({ address: String(address), length: String(body.length) })
            try {
                return await this._request(`/api/instances/${encodeURIComponent(this.instanceId)}/kernel/Load?${query}`, body, 'POST', true)
            } catch (error) {
                if (error.httpStatus === 404) this.instanceId = null
                throw error
            }
        })
    }
    LoadBookEKernel(kernel) {
        if (this._closing || this.closed) return Promise.reject(new Error('Session is closed'))
        const bytes = binaryBytes(kernel)
        return this._enqueue(async () => {
            await this.ready
            return this._request(`/api/instances/${encodeURIComponent(this.instanceId)}/sbl/LoadKernel`, bytes, 'POST', true)
        })
    }
    ListInstances() { return this._enqueue(() => this._request('/api/instances', undefined, 'GET')) }
    Close() {
        if (this._closePromise) return this._closePromise
        this._closing = true
        this._closePromise = this._enqueue(async () => {
            try { await this.ready } catch { this.closed = true; return }
            try {
                if (this.instanceId) await this._request('/api/close', { instanceId: this.instanceId })
            } catch (error) { if (error.httpStatus !== 404) throw error }
            finally { this.instanceId = null; this.closed = true }
        })
        return this._closePromise
    }
    // Positional conveniences for the stock ECU loader. UDS stays under .uds.
    Connect() { return this.ecu.Connect() }
    UnlockECU() { return this.ecu.UnlockECU() }
    EnableProgrammingMode() { return this.ecu.EnableProgrammingMode() }
    WriteMemory(address, data) { return this.ecu.WriteMemory({ address, data }) }
    ExecuteMemory(address) { return this.ecu.ExecuteMemory({ address }) }
}
