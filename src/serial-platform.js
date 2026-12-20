import { APIError, ECU_METHODS, UDS_METHODS, binaryBytes, toHex } from './api.js'
import Serial from './CommunicationService/CommunicationService_Serial.js'
import GSUSB from './CommunicationService/CommunicationService_GSUSB.js'
import { normalizePassword } from './recovery.js'
import { WebCANService, loadWebAssemblyModule } from './CommunicationService/CommunicationService_WebAssembly.js'

const types = { GMCAN: 0, E38: 1, E78: 2, E92: 3, E39: 4, E67: 5 }
const recoveryTypes = ['E39', 'E78', 'E92', 'GPEC2A']
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let adapter
let active
const loadModule = () => loadWebAssemblyModule('ecu-service.mjs')
const byteFields = ['data', 'payload', 'parameters', 'key', 'nodeIdentification', 'definition', 'controlState', 'optionRecord', 'eventWindow']

// Record only protocol metadata, never firmware contents. A missing response
// can then be distinguished from a busy flash writer or a stalled ISO-TP send.
class FlashTiming {
    constructor(can) {
        this.can = can
        this.started = performance.now()
        this.requests = []
    }

    send(bytes) {
        const request = {
            service: bytes[0], bytes: bytes.length, sequence: bytes[0] === 0x36 ? bytes[1] : undefined,
            started: performance.now(), before: this.can.canFrames
        }
        this.closePending('no response')
        this.requests.push(request)
        this.pending = request
        return request
    }

    closePending(response) {
        if (!this.pending) return
        this.pending.response = response
        this.pending.elapsedMs = Math.round(performance.now() - this.pending.started)
        const frames = this.can.canFrames
        this.pending.sentFrames = frames.sent - this.pending.before.sent
        this.pending.echoes = frames.echoes - this.pending.before.echoes
        this.pending.flowControls = frames.flowControls - this.pending.before.flowControls
        this.pending = undefined
    }

    receive(bytes) {
        if (bytes[0] === 0x71 && bytes[1] === 1 && bytes[2] === 0xff &&
            bytes[3] === 1 && bytes[5] === 2)
            this.eraseMs = Math.round(performance.now() - this.started)
        const request = this.pending
        if (!request) return
        if (bytes[0] === 0x7f && bytes[1] === request.service) {
            if (bytes[2] !== 0x78) this.closePending('NRC 0x' + bytes[2].toString(16))
        } else if (bytes[0] === request.service + 0x40 &&
            (request.service !== 0x36 || bytes[1] === request.sequence)) {
            this.closePending('OK')
        }
    }

    summary() {
        this.closePending('no response')
        const services = {}
        for (const request of this.requests) {
            const service = '0x' + request.service.toString(16)
            const stats = services[service] ??= { requests: 0, bytes: 0, elapsedMs: 0, transmitMs: 0, busy: 0, missing: 0 }
            stats.requests++
            stats.bytes += request.bytes
            stats.elapsedMs += request.elapsedMs
            stats.transmitMs += request.transmitMs ?? 0
            if (request.response === 'NRC 0x21') stats.busy++
            if (request.response === 'no response') stats.missing++
        }
        const slowest = this.requests.slice().sort((a, b) => b.elapsedMs - a.elapsedMs).slice(0, 5)
            .map(({ started, before, ...request }) => request)
        return { eraseMs: this.eraseMs, services, slowest }
    }
}

export class API {
    constructor(options = {}) {
        this.options = options
        this.queue = Promise.resolve()
        this.writes = new Set()
        this.flashBlocks = []
        this.ecu = Object.fromEntries(ECU_METHODS.map(method => [method, params => this.call('ecu', method, params)]))
        this.uds = Object.fromEntries(UDS_METHODS.map(method => [method, params => this.call('uds', method, params)]))
        this.ready = this.open()
    }
    async open() {
        const { type = 'E78', baudRate = 500000, mode = 'stock', extended = false, bamBookE = false, bamAutobaud = false } = this.options
        if (extended || (mode === 'stock' ? !(type in types) :
            mode !== 'bam' || !bamBookE || !recoveryTypes.includes(type)))
            throw new Error('Unsupported ECU session or recovery mode.')
        const transport = this.options.transport || adapter
        if (!transport?.Ready()) throw new Error('Connect a CAN adapter first.')
        if (mode === 'bam') {
            if (transport.protocol !== 'gs_usb') throw new Error('Select a CANable adapter for BAM recovery.')
            const rates = { E39: [400000], E78: [200000], E92: [200000, 100000], GPEC2A: [100000, 200000, 250000, 400000] }
            if (!rates[type].includes(baudRate) || (bamAutobaud && (type !== 'GPEC2A' || baudRate !== 200000)))
                throw new Error('Unsupported BAM recovery bitrate.')
        }
        if (active) throw new Error('Another ECU session is active.')
        active = this
        this.adapter = transport
        try {
            this.module = await (this.options.moduleFactory || loadModule)()
            // A legacy gs_usb adapter can retransmit an unacknowledged frame
            // indefinitely. Do not probe at 500 kbit/s while the ROM is at its
            // boot bitrate. A recovery session starts directly at that rate.
            if (mode === 'stock') await this.openDiagnostic(baudRate)
        } catch (error) {
            await this.cleanup()
            throw error
        }
    }
    attachBridge(transport, diagnostic = false, onReceive) {
        const module = this.module
        this.bridge = new module.WebCommunicationService({
            Ready: () => !this.error && (!diagnostic || !this.writes.size) && transport.Ready(),
            Send: bytes => {
                const request = diagnostic ? this.flashTiming?.send(bytes) : undefined
                const write = transport.Send(bytes.slice())
                this.writes.add(write)
                write.then(() => {
                    if (request) request.transmitMs = Math.round(performance.now() - request.started)
                    this.writes.delete(write)
                }, error => { this.error = error; this.writes.delete(write) })
            }
        })
        const address = module.CommunicationServiceAddress(this.bridge)
        this.bridgeTransport = transport
        this.callback = transport.RegisterReceiveCallBack((_service, bytes) => {
            if (diagnostic) this.flashTiming?.receive(bytes)
            if (diagnostic && bytes[0] === 0x7F && bytes.length >= 3)
                this.rejection = { requestService: bytes[1], negativeResponseCode: bytes[2] }
            const pointer = module._malloc(bytes.length)
            try {
                module.HEAPU8.set(bytes, pointer)
                module._ECUReceive(address, pointer, bytes.length)
            } finally { module._free(pointer) }
            onReceive?.(bytes)
            return bytes.length
        })
    }
    async openDiagnostic(bitRate) {
        const { type = 'E78', txId = 0x7E0, rxId = 0x7E8,
            responseTimeoutMs = 1000, responsePendingTimeoutMs = 10000 } = this.options
        this.can = new WebCANService(this.adapter, { bitRate, closeTransport: false })
        this.transport = this.can.GetISOTPService(rxId, txId)
        await this.transport.Connect()
        this.attachBridge(this.transport, true)
        this.native = new this.module.ECUService(types[type] ?? types.GMCAN,
            this.bridge, responseTimeoutMs, this.adapter.protocol === 'gs_usb' ? 2000 : 10000, responsePendingTimeoutMs,
            this.can.maximumTransmitPayload)
    }
    detachBridge() {
        if (this.callback !== undefined) this.bridgeTransport.UnRegisterReceiveCallBack(this.callback)
        this.callback = undefined
        this.native?.delete()
        this.bridge?.delete()
        this.native = this.bridge = this.bridgeTransport = undefined
    }
    async closeDiagnostic() {
        this.detachBridge()
        try { await this.can?.Close() }
        finally { this.can = this.transport = undefined }
    }
    LoadBookEKernel(kernel) {
        return this.enqueue(async () => {
            if (this.options.mode !== 'bam' || !this.options.bamBookE)
                throw new Error('Open a Book E recovery session first.')
            const { type, baudRate, bamAutobaud } = this.options
            const password = binaryBytes(normalizePassword(this.options.shadowPassword))
            const bytes = binaryBytes(kernel)
            await this.closeDiagnostic()
            await this.adapter.Configure(baudRate, { oneShot: true, recovery: true })
            let result
            try {
                if (bamAutobaud) {
                    const wake = new Uint8Array(20)
                    new DataView(wake.buffer).setUint32(0, 0xFFFFFFFE, true)
                    await this.adapter.Send(wake)
                    await sleep(20)
                    // Firmware lacking one-shot may still have an unacknowledged
                    // wake frame queued. Reset the channel before sending the password.
                    await this.adapter.Configure(baudRate, { oneShot: true, recovery: true })
                }
                let wakeEcho
                const waitForEcho = ms => new Promise(resolve => {
                    const finish = () => {
                        clearTimeout(timer)
                        wakeEcho = undefined
                        resolve()
                    }
                    const timer = setTimeout(finish, ms)
                    wakeEcho = finish
                })
                this.attachBridge(this.adapter, false, frame => {
                    // A USB transmit echo indicates only that the adapter
                    // queued a frame. Wake on the actual ECU's CAN echo.
                    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
                    if (view.getUint32(0, true) === 0xFFFFFFFF &&
                        [1, 2, 3, 0x31].includes(view.getUint32(4, true))) wakeEcho?.()
                })
                result = await this.module.LoadBookEKernel(type, this.bridge, password, bytes, waitForEcho)
                await Promise.all(this.writes)
                if (this.error) throw this.error
                if (!result.complete) {
                    const fallback = type === 'E92' && baudRate === 200000 &&
                        !result.sblLoaded && result.failure.includes('password echo timeout')
                    throw new APIError(result.failure || 'BAM echo verification failed', {
                        ...result, stage: result.sblLoaded ? 'Book E kernel upload' : 'BAM SBL upload',
                        recoveryBaudFallback: fallback
                    })
                }
            } finally {
                this.detachBridge()
                await this.adapter.StopCAN()
            }
            await this.openDiagnostic(500000)
            const deadline = Date.now() + 5000
            do {
                const probe = await this.native.ProbeKernel()
                await Promise.all(this.writes)
                if (this.error) throw this.error
                if (probe.running) return { ...result, ok: true }
                await sleep(50)
            } while (Date.now() < deadline)
            throw new APIError('BAM upload completed but the programming kernel did not respond at 500 kbit/s.')
        }, 'LoadBookEKernel')
    }
    enqueue(action, operation) {
        if (this.closing) return Promise.reject(new Error('Session is closed'))
        const pending = this.queue.then(async () => {
            await this.ready
            this.rejection = undefined
            const result = await action()
            await Promise.all(this.writes)
            if (this.error) throw this.error
            const errorCode = typeof result === 'number' ? result : result.errorCode
            if (errorCode) throw new APIError(`${operation}: ${errorCode === 2 ? 'Timeout' : 'ECU error ' + errorCode}`, { errorCode, ...this.rejection })
            if (result.status) {
                const status = ['Ok', 'Timeout', 'NegativeResponse', 'InvalidArgument', 'CompressionError'][result.status] || `UDS error ${result.status}`
                const nrc = result.code ? ` (NRC 0x${result.code.toString(16).padStart(2, '0')})` : ''
                throw new APIError(`${operation}: ${result.stage ? result.stage + ': ' : ''}${status}${nrc}`, {
                    status, negativeResponseCode: result.code, stage: result.stage
                })
            }
            return typeof result === 'number' ? { ok: true, errorCode: result } :
                { ...result, ...(result.status === 0 ? { status: 'Ok', negativeResponseCode: 0 } : {}), ok: true }
        })
        this.queue = pending.catch(() => {})
        return pending
    }
    call(family, method, params = {}) {
        return this.enqueue(async () => {
            if (family === 'ecu') {
                if (method === 'ProbeKernel' && this.options.mode === 'bam' && !this.native)
                    return { running: false, errorCode: 0 }
                if (!this.native) throw new Error('Programming kernel is unavailable.')
                const args = method === 'SuppressBroadcastMessages' ? [params.suppress] :
                    method === 'ReadMemory' ? [params.address, params.length] :
                    method === 'WriteMemory' ? [params.address, binaryBytes(params.data)] :
                    method === 'ExecuteMemory' ? [params.address] : []
                return this.native[method](...args)
            }
            if (!this.native) throw new Error('Programming kernel is unavailable.')
            if (method === 'GetFlashLayout') {
                this.flashBlocks = flashLayout(this.options.type || 'E78')
                return { blocks: this.flashBlocks }
            }
            const input = { ...params }
            for (const key of byteFields) if (input[key] != null) input[key] = binaryBytes(input[key])
            if (input.identifiers != null && method !== 'ReadDataByIdentifier') input.identifiers = binaryBytes(input.identifiers)
            if (['ReadMemoryByAddress', 'WriteMemoryByAddress', 'RequestDownload', 'RequestUpload'].includes(method)) {
                input.address = BigInt(input.address)
                if (input.size != null) input.size = BigInt(input.size)
            }
            const result = await this.native.CallUDS(method, input)
            if (result.blocks && result.status === 0) {
                for (const block of result.blocks) block.sha256 = toHex(block.sha256)
                this.flashBlocks = result.blocks
            }
            return result
        }, `${family}.${method}`)
    }
    FlashBlock({ blockId, address, data }) {
        return this.enqueue(async () => {
            const bytes = binaryBytes(data)
            if (!this.flashBlocks.some(block => block.id === blockId && block.address === address && block.length === bytes.length))
                throw new Error('Request a matching flash block map before programming.')
            const timing = new FlashTiming(this.can)
            this.flashTiming = timing
            let result
            try {
                result = await this.native.FlashBlock(blockId, address, bytes)
                await Promise.all(this.writes)
                return { ...result, diagnostics: timing.summary() }
            } finally {
                this.flashTiming = undefined
                console.info(`ECU flash block ${blockId}`, JSON.stringify({ address, length: bytes.length, ...result, ...timing.summary() }))
            }
        }, `FlashBlock ${blockId}`)
    }
    Connect() { return this.ecu.Connect() }
    UnlockECU() { return this.ecu.UnlockECU() }
    EnableProgrammingMode() { return this.ecu.EnableProgrammingMode() }
    WriteMemory(address, data) { return this.ecu.WriteMemory({ address, data }) }
    ExecuteMemory(address) { return this.ecu.ExecuteMemory({ address }) }
    async cleanup() {
        try { await this.closeDiagnostic() }
        finally { if (active === this) active = undefined }
    }
    Close() {
        if (!this.closing) this.closing = this.queue.then(async () => {
            try { await this.ready } catch { return }
            await this.cleanup()
        })
        return this.closing
    }
}
function flashLayout(type) {
    const groups = ['E38', 'E67'].includes(type) ? [[8, 0x2000], [30, 0x10000], [8, 0x2000]] :
        ['E39', 'E78'].includes(type) ? [[1, 0x4000], [2, 0xC000], [1, 0x4000], [2, 0x10000], [22, 0x20000]] :
        [[8, 0x4000], [2, 0x10000], [2, 0x20000], [2, 0x40000], [6, 0x80000]]
    const blocks = []
    let address = 0
    for (const [count, length] of groups) for (let i = 0; i < count; i++) {
        blocks.push({ id: blocks.length, address, length })
        address += length
    }
    return blocks
}
export const apiFactory = options => new API(options)
const serialBaudRates = [9600, 19200, 38400, 57600, 115200, 230400, 250000, 460800, 500000, 921600, 1000000, 2000000]
const baudRateStorageKey = 'ECUFlasher.SerialBaudRate'
const adapterStorageKey = 'ECUFlasher.AdapterType'
export let supportsRecovery = false
try { supportsRecovery = localStorage.getItem(adapterStorageKey) === 'gs_usb' } catch { /* Browser storage is optional. */ }

export function initExtension(document, isBusy, onCapabilitiesChange = () => {}) {
    const panel = document.createElement('section')
    panel.className = 'panel'
    panel.innerHTML = `<h2>CAN adapter</h2>
        <div class="field">
            <label for="adapter-type">Device</label>
            <select id="adapter-type"><option value="slcan">SLCAN (Web Serial)</option><option value="gs_usb">CANable / candleLight (WebUSB)</option></select>
        </div>
        <div class="field" id="serial-options">
            <label for="serial-baud">Serial baud rate</label>
            <select id="serial-baud">${serialBaudRates.map(rate => `<option value="${rate}">${rate}</option>`).join('')}</select>
        </div>
        <details id="canable-linux-tip" hidden>
            <summary>Linux WebUSB setup</summary>
            <p class="hint">Linux normally binds candleLight adapters to SocketCAN. Install the <a href="https://github.com/FL0WL0W/ECU-Flasher-GUI/blob/main/linux/60-ecu-flasher-canable.rules" target="_blank" rel="noopener">udev rule</a> to grant USB access and release the adapter from the kernel driver.</p>
            <pre style="white-space:pre-wrap;overflow-wrap:anywhere"><code>curl -LO https://raw.githubusercontent.com/FL0WL0W/ECU-Flasher-GUI/main/linux/60-ecu-flasher-canable.rules
sudo install -m 0644 60-ecu-flasher-canable.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules</code></pre>
            <p class="hint">Unplug and reconnect the adapter after installing the rule. If the browser is installed as a snap, it may also need raw USB access (<code>sudo snap connect chromium:raw-usb</code> for Chromium).</p>
        </details>
        <button class="settings-button" id="serial-connect">Connect</button>
        <p class="hint" role="status" id="serial-status"></p>`
    document.querySelector('.intro').after(panel)
    const baudRate = panel.querySelector('#serial-baud')
    const adapterType = panel.querySelector('#adapter-type')
    const serialOptions = panel.querySelector('#serial-options')
    const linuxTip = panel.querySelector('#canable-linux-tip')
    const isLinux = /linux/i.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '')
    const updateAdapter = () => {
        serialOptions.hidden = adapterType.value === 'gs_usb'
        linuxTip.hidden = !(adapterType.value === 'gs_usb' && isLinux)
        supportsRecovery = adapterType.value === 'gs_usb'
        onCapabilitiesChange()
    }
    try {
        const saved = localStorage.getItem(adapterStorageKey)
        if (saved === 'slcan' || saved === 'gs_usb') adapterType.value = saved
    } catch { /* Adapter selection remains usable without browser storage. */ }
    adapterType.addEventListener('change', () => {
        updateAdapter()
        try { localStorage.setItem(adapterStorageKey, adapterType.value) } catch { /* Keep the selected adapter usable. */ }
    })
    updateAdapter()
    baudRate.value = '115200'
    try {
        const saved = Number(localStorage.getItem(baudRateStorageKey))
        if (serialBaudRates.includes(saved)) baudRate.value = String(saved)
    } catch { /* Serial configuration remains usable without browser storage. */ }
    baudRate.addEventListener('change', () => {
        try { localStorage.setItem(baudRateStorageKey, baudRate.value) } catch { /* Keep the selected rate usable. */ }
    })
    const button = panel.querySelector('#serial-connect')
    const status = panel.querySelector('#serial-status')
    button.addEventListener('click', async () => {
        if (isBusy() || active) return
        button.disabled = true
        baudRate.disabled = true
        adapterType.disabled = true
        try {
            if (adapter?.Ready()) { await adapter.Close(); status.textContent = 'Disconnected'; button.textContent = 'Connect' }
            else {
                await adapter?.Close()
                adapter = adapterType.value === 'gs_usb' ? new GSUSB() : new Serial({ baudRate: Number(baudRate.value) })
                // Discard unsolicited adapter records while no ECU session owns CAN.
                adapter.RegisterReceiveCallBack((_service, bytes) => active ? 0 : bytes.length)
                await adapter.Connect()
                status.textContent = 'Connected'
                button.textContent = 'Disconnect'
            }
        } catch (error) { status.textContent = error.message }
        finally {
            button.disabled = false
            baudRate.disabled = Boolean(adapter?.Ready())
            adapterType.disabled = baudRate.disabled
        }
    })
}
