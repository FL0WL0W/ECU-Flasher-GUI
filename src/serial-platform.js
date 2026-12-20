import { APIError, ECU_METHODS, UDS_METHODS, binaryBytes, toHex } from './api.js'
import Serial from './CommunicationService/CommunicationService_Serial.js'
import GSUSB from './CommunicationService/CommunicationService_GSUSB.js'
import { WebCANService } from './CommunicationService/CommunicationService_WebAssembly.js'

const types = { GMCAN: 0, E38: 1, E78: 2, E92: 3, E39: 4, E67: 5 }
let adapter
let active
const loadModule = async () => {
    const { default: create } = await import(/* webpackIgnore: true */ new URL('wasm/ecu-service.mjs', document.baseURI).href)
    return create()
}
const byteFields = ['data', 'payload', 'parameters', 'key', 'nodeIdentification', 'definition', 'controlState', 'optionRecord', 'eventWindow']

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
        const { type = 'E78', baudRate = 500000, txId = 0x7E0, rxId = 0x7E8, mode = 'stock', extended = false,
            responseTimeoutMs = 1000, responsePendingTimeoutMs = 10000 } = this.options
        if (mode !== 'stock' || !(type in types) || extended) throw new Error('This adapter session supports stock ECUs with standard CAN identifiers only.')
        const transport = this.options.transport || adapter
        if (!transport?.Ready()) throw new Error('Connect a CAN adapter first.')
        if (active) throw new Error('Another ECU session is active.')
        active = this
        try {
            this.can = new WebCANService(transport, { bitRate: baudRate, closeTransport: false })
            this.transport = this.can.GetISOTPService(rxId, txId)
            const [module] = await Promise.all([(this.options.moduleFactory || loadModule)(), this.transport.Connect()])
            this.module = module
            this.bridge = new module.WebCommunicationService({
                Ready: () => !this.error && !this.writes.size && this.transport.Ready(),
                Send: bytes => {
                    const write = this.transport.Send(bytes.slice())
                    this.writes.add(write)
                    write.then(() => this.writes.delete(write), error => { this.error = error; this.writes.delete(write) })
                }
            })
            const address = module.CommunicationServiceAddress(this.bridge)
            this.callback = this.transport.RegisterReceiveCallBack((_service, bytes) => {
                if (bytes[0] === 0x7F && bytes.length >= 3) this.rejection = { requestService: bytes[1], negativeResponseCode: bytes[2] }
                const pointer = module._malloc(bytes.length)
                try {
                    module.HEAPU8.set(bytes, pointer)
                    module._ECUReceive(address, pointer, bytes.length)
                } finally { module._free(pointer) }
                return bytes.length
            })
            this.native = new module.ECUService(types[type], this.bridge, responseTimeoutMs, 10000, responsePendingTimeoutMs)
        } catch (error) {
            await this.cleanup()
            throw error
        }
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
                const args = method === 'SuppressBroadcastMessages' ? [params.suppress] :
                    method === 'ReadMemory' ? [params.address, params.length] :
                    method === 'WriteMemory' ? [params.address, binaryBytes(params.data)] :
                    method === 'ExecuteMemory' ? [params.address] : []
                return this.native[method](...args)
            }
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
        return this.enqueue(() => {
            const bytes = binaryBytes(data)
            if (!this.flashBlocks.some(block => block.id === blockId && block.address === address && block.length === bytes.length))
                throw new Error('Request a matching flash block map before programming.')
            return this.native.FlashBlock(blockId, address, bytes)
        }, `FlashBlock ${blockId}`)
    }
    Connect() { return this.ecu.Connect() }
    UnlockECU() { return this.ecu.UnlockECU() }
    EnableProgrammingMode() { return this.ecu.EnableProgrammingMode() }
    WriteMemory(address, data) { return this.ecu.WriteMemory({ address, data }) }
    ExecuteMemory(address) { return this.ecu.ExecuteMemory({ address }) }
    async cleanup() {
        if (this.callback !== undefined) this.transport.UnRegisterReceiveCallBack(this.callback)
        this.native?.delete()
        this.bridge?.delete()
        try { await this.can?.Close() }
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

export function initExtension(document, isBusy) {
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

export const supportsRecovery = false
