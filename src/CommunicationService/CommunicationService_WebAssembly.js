import ICommunicationService from './ICommunicationService.js'

export async function loadWebAssemblyModule(name) {
    const version = typeof WASM_ASSET_VERSION === 'string' ? WASM_ASSET_VERSION : ''
    const base = new URL('wasm/', document.baseURI)
    const assetURL = file => {
        const url = new URL(file, base)
        if (version) url.searchParams.set('v', version)
        return url.href
    }
    const { default: createModule } = await import(/* webpackIgnore: true */ assetURL(name))
    return createModule(version ? { locateFile: assetURL } : {})
}

let modulePromise
export function loadEmbeddedIOServices() {
    modulePromise ??= loadWebAssemblyModule('embedded-io.mjs')
        .catch(error => { modulePromise = undefined; throw error })
    return modulePromise
}

/** JavaScript lifetime/transport adapter; CAN and ISO-TP run in C++. */
export class WebCANService {
    #moduleFactory
    #module
    #communicationService
    #directUSB = false
    #can
    #timer
    #receiveCallback
    #endpoints = new Map()
    #connecting
    #closing
    #writes = new Set()
    #error
    #canFrames = { sent: 0, received: 0, echoes: 0, flowControls: 0 }

    constructor(transport, { bitRate = 500000, timeout = 1000, moduleFactory = loadEmbeddedIOServices, closeTransport = true } = {}) {
        if(!(transport instanceof ICommunicationService)) throw new TypeError('Expected an ICommunicationService')
        this.transport = transport
        this.closeTransport = closeTransport
        // A classic ISO-TP first frame carries six bytes and each subsequent
        // frame carries seven. Reserve one slot in SLCAN's 64-frame queue.
        this.maximumTransmitPayload = transport.protocol === 'gs_usb' ? 4095 : 6 + (64 - 2) * 7
        this.bitRate = bitRate
        this.timeout = timeout
        this.#moduleFactory = moduleFactory
    }

    get lastError() { return this.#error ?? this.transport.lastError }
    get canFrames() { return this.#directUSB ? this.transport.Stats() : { ...this.#canFrames } }
    get diagnostics() {
        return { implementation: 'EmbeddedIOServices WebAssembly', bitRate: this.bitRate,
            ready: this.Ready(), pendingWrites: this.#writes.size + (this.#directUSB ? this.transport.PendingWrites() : 0), lastError: this.lastError }
    }

    Ready() { return !!this.#can && !this.#closing && !this.lastError && this.#writes.size === 0 && (!this.#directUSB || this.transport.PendingWrites() === 0) && this.#can.Ready() }

    #send(bytes) {
        // C++ memory views are borrowed, including stack-backed SLCAN commands.
        const copy = bytes.slice()
        if (this.transport.protocol === 'gs_usb') this.#canFrames.sent++
        const write = Promise.resolve().then(() => this.transport.Send(copy))
        this.#writes.add(write)
        write.then(() => this.#writes.delete(write), error => {
            this.#writes.delete(write)
            this.#error = error
        })
    }

    async flushWrites() {
        while(this.#writes.size) await Promise.all([...this.#writes])
        if (this.#directUSB) await this.transport.Flush()
        if(this.lastError) throw this.lastError
    }

    async Connect() {
        if(this.#closing) throw new Error('WebAssembly CAN service is closing')
        if(this.#connecting) return this.#connecting
        if(this.#can) {
            if(this.lastError) throw this.lastError
            return
        }
        // Start the device connection immediately, preserving the user gesture
        // for WebSerial permission prompts while WebAssembly loads in parallel.
        const task = (async () => {
            const [module] = await Promise.all([this.#moduleFactory(), this.transport.Connect()])
            this.#module = module
            this.#error = undefined
            const gsUsb = this.transport.protocol === 'gs_usb'
            const direct = gsUsb && this.transport.NativeTransport?.(module)
            this.#directUSB = !!direct
            this.#communicationService = direct || new module.WebCommunicationService({
                Send: bytes => this.#send(bytes),
                Ready: () => this.transport.Ready()
            })
            this.#timer = new module.WebTimerService()
            this.#can = gsUsb ? new module.CANService_GSUSB(this.#communicationService) :
                new module.CANService_SLCAN(this.#communicationService)
            if (!direct) this.#receiveCallback = this.transport.RegisterReceiveCallBack((_service, bytes) => {
                if (gsUsb) {
                    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                    if (view.getUint32(0, true) === 0xFFFFFFFF) {
                        this.#canFrames.received++
                        if ((bytes[12] >> 4) === 3) this.#canFrames.flowControls++
                    } else this.#canFrames.echoes++
                }
                return this.#communicationService.Receive(bytes)
            })
            if (gsUsb) await this.transport.Configure(this.bitRate)
            else if(!this.#can.Initialize(this.bitRate)) throw new RangeError(`Unsupported SLCAN bit rate: ${this.bitRate}`)
            await this.flushWrites()
        })()
        this.#connecting = task
        try { await task }
        catch(error) {
            this.#error = error
            this.#destroy()
            if (this.closeTransport) await this.transport.Close()
            throw error
        } finally { this.#connecting = undefined }
    }

    GetISOTPService(listenId, transmitId) {
        for(const id of [listenId, transmitId]) {
            if(!Number.isInteger(id) || id < 0 || id > 0x1FFFFFFF) throw new RangeError('Invalid CAN identifier')
        }
        const key = `${listenId}:${transmitId}`
        if(!this.#endpoints.has(key))
            this.#endpoints.set(key, new CommunicationService_WebAssembly(this, listenId, transmitId))
        return this.#endpoints.get(key)
    }

    nativeEndpoint(listenId, transmitId) { return this.#can.GetISOTPService(listenId, transmitId, this.#timer) }

    #destroy() {
        if(this.#receiveCallback !== undefined) this.transport.UnRegisterReceiveCallBack(this.#receiveCallback)
        this.#receiveCallback = undefined
        this.#can?.delete()
        if (this.#directUSB) this.transport.ReleaseNativeTransport()
        else this.#communicationService?.delete()
        this.#directUSB = false
        this.#timer?.delete()
        this.#can = this.#communicationService = this.#timer = this.#module = undefined
    }

    async Close() {
        if(this.#closing) return this.#closing
        const close = (async () => {
            await this.#connecting?.catch(() => {})
            await Promise.all([...this.#endpoints.values()].map(endpoint => endpoint.Close()))
            try {
                await this.flushWrites()
                if (this.#can && this.transport.Ready()) {
                    if (this.transport.protocol === 'gs_usb') await this.transport.StopCAN()
                    else await this.transport.Send(new Uint8Array([67, 13])) // C\r closes SLCAN.
                }
            }
            finally {
                this.#destroy()
                try { if (this.closeTransport) await this.transport.Close() }
                finally { this.#error = undefined }
            }
        })()
        this.#closing = close
        try { await close }
        finally { this.#closing = undefined }
    }
}

/** Exposes a borrowed C++ ISO-TP endpoint through the editor's JS interface. */
export default class CommunicationService_WebAssembly extends ICommunicationService {
    #owner
    #native
    #callback
    #connecting
    #sending = false
    #revision = 0

    constructor(owner, listenId, transmitId) {
        super()
        this.#owner = owner
        this.ListenId = listenId
        this.TransmitId = transmitId
    }

    get diagnostics() {
        return { listenId: this.ListenId, transmitId: this.TransmitId, lastError: this.lastError,
            can: this.#owner.diagnostics }
    }

    async Connect() {
        if(this.#connecting) return this.#connecting
        const connect = (async () => {
            await this.#owner.Connect()
            if(this.#native) return
            this.#native = this.#owner.nativeEndpoint(this.ListenId, this.TransmitId)
            this.#callback = this.#native.RegisterReceiveCallBack(bytes => {
                this._ReceiveData(bytes)
                return bytes.length
            })
            this.lastError = undefined
        })()
        this.#connecting = connect
        try { await connect }
        finally { this.#connecting = undefined }
    }

    Ready() { return !!this.#native && !this.#sending && this.#owner.Ready() && this.#native.Ready() }

    async Send(data) {
        const bytes = this._Bytes(data).slice()
        if(bytes.length < 1 || bytes.length > this.#owner.maximumTransmitPayload)
            throw new RangeError(`ISO-TP transmit payload must be 1..${this.#owner.maximumTransmitPayload} bytes for this adapter`)
        await this.Connect()
        if(this.#sending) throw new Error('ISO-TP transmitter is busy')
        const native = this.#native
        const revision = this.#revision
        const deadline = Date.now() + this.#owner.timeout
        const waitReady = async () => {
            for(;;) {
                if(this.#revision !== revision || this.#native !== native) throw new Error('ISO-TP endpoint closed')
                if(this.#owner.lastError) throw this.#owner.lastError
                if(this.#owner.Ready() && native.Ready()) return
                if(Date.now() >= deadline) throw new Error('Timeout waiting for WebAssembly ISO-TP transport')
                await new Promise(resolve => setTimeout(resolve, 1))
            }
        }
        this.#sending = true
        try {
            await waitReady()
            if(this.#revision !== revision || this.#native !== native) throw new Error('ISO-TP endpoint closed')
            native.Send(bytes)
            await waitReady()
            await this.#owner.flushWrites()
        } catch(error) { this.lastError = error; throw error }
        finally { this.#sending = false }
    }

    async Close() {
        await this.#connecting?.catch(() => {})
        // Unregister after an in-progress native receive callback has returned.
        await Promise.resolve()
        this.#revision++
        if(this.#native) this.#native.UnRegisterReceiveCallBack(this.#callback)
        // The CAN service owns and deletes C++ ISO-TP endpoints.
        this.#native = this.#callback = undefined
        this._ClearReceiveBuffer()
    }
}
