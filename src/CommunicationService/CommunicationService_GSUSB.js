import ICommunicationService from './ICommunicationService.js'

export const gsUsbFilter = { vendorId: 0x1D50, productId: 0x606F }
const frameSize = 20
const readsInFlight = 16
const writesInFlight = 10

function words(...values) {
    const bytes = new Uint8Array(values.length * 4)
    const view = new DataView(bytes.buffer)
    values.forEach((value, index) => view.setUint32(index * 4, value, true))
    return bytes
}

/** Calculate exact CAN bit timing using the adapter's reported limits. */
export function bitTiming(constraints, bitRate, { recovery = false } = {}) {
    const [, clock, tseg1Min, tseg1Max, tseg2Min, tseg2Max, sjwMax, brpMin, brpMax, brpInc] =
        Array.from({ length: 10 }, (_, index) => constraints.getUint32(index * 4, true))
    if (!Number.isInteger(bitRate) || bitRate <= 0 || !clock || !brpInc ||
        !brpMin || brpMax < brpMin || brpMax > 65536 || tseg1Max > 1024 || tseg2Max > 1024 ||
        tseg1Min < 1 || tseg2Min < 1 || !sjwMax)
        throw new Error('Invalid gs_usb CAN bit timing or adapter limits.')
    // Match the proven WiCAN BAM configuration at 200 and 400 kbit/s.
    const target = recovery ? 0.8 : bitRate > 800000 ? 0.75 : bitRate > 500000 ? 0.8 : 0.875
    let best
    for (let brp = brpMin; brp <= brpMax; brp += brpInc) {
        const quanta = clock / (bitRate * brp)
        if (!Number.isInteger(quanta)) continue
        for (let tseg2 = tseg2Min; tseg2 <= tseg2Max; tseg2++) {
            const tseg1 = quanta - 1 - tseg2
            if (tseg1 < Math.max(2, tseg1Min) || tseg1 > tseg1Max) continue
            const error = Math.abs((1 + tseg1) / quanta - target)
            if (!best || error < best.error || (error === best.error && quanta > best.quanta))
                best = { brp, tseg1, tseg2, error, quanta }
        }
    }
    if (!best) throw new Error(`Adapter cannot configure ${bitRate} bit/s CAN.`)
    const prop = Math.floor(best.tseg1 / 2)
    const phase1 = best.tseg1 - prop
    // A one-quantum SJW is very short on high-clock CAN controllers.
    // Allow resynchronization within the phase segment limits.
    const sjw = Math.max(1, Math.min(sjwMax, phase1, Math.floor(best.tseg2 * (recovery ? 0.75 : 0.5))))
    return words(prop, phase1, best.tseg2, sjw, best.brp)
}

export default class CommunicationService_GSUSB extends ICommunicationService {
    protocol = 'gs_usb'
    #device
    #interface
    #input
    #output
    #reading
    #started = false
    #closing = false
    #writes = new Set()
    #writeQueue = []
    #activeWrites = 0

    Ready() { return Boolean(this.#device?.opened && !this.#closing && !this.lastError) }

    async Connect() {
        if (this.Ready()) return
        if (!globalThis.navigator?.usb) throw new Error('WebUSB is not supported in this browser.')
        if (this.#device) await this.Close()
        const devices = (await navigator.usb.getDevices()).filter(device =>
            device.vendorId === gsUsbFilter.vendorId && device.productId === gsUsbFilter.productId)
        const device = devices.length === 1 ? devices[0] : await navigator.usb.requestDevice({ filters: [gsUsbFilter] })
        this.#device = device
        try {
            await device.open()
            if (!device.configuration) await device.selectConfiguration(1)
            const iface = device.configuration.interfaces.find(entry => entry.alternate.interfaceClass === 0xFF &&
                entry.alternate.endpoints.some(endpoint => endpoint.type === 'bulk' && endpoint.direction === 'in') &&
                entry.alternate.endpoints.some(endpoint => endpoint.type === 'bulk' && endpoint.direction === 'out'))
            if (!iface) throw new Error('No gs_usb bulk interface found.')
            this.#interface = iface.interfaceNumber
            this.#input = iface.alternate.endpoints.find(endpoint => endpoint.type === 'bulk' && endpoint.direction === 'in')
            this.#output = iface.alternate.endpoints.find(endpoint => endpoint.type === 'bulk' && endpoint.direction === 'out')
            await device.claimInterface(this.#interface)
            await this.#controlOut(0, words(0xBEEF))
            this.lastError = undefined
            this.#reading = this.#read()
        } catch (error) {
            await device.close().catch(() => {})
            this.#device = undefined
            throw error
        }
    }

    #setup(request) {
        return { requestType: 'vendor', recipient: 'interface', request, value: 0, index: this.#interface }
    }

    async #controlOut(request, bytes) {
        const result = await this.#device.controlTransferOut(this.#setup(request), bytes)
        if (result.status !== 'ok' || result.bytesWritten !== bytes.length)
            throw new Error(`gs_usb control request ${request} failed.`)
    }

    async Configure(bitRate, { oneShot = false, recovery = false } = {}) {
        if (!this.Ready()) throw new Error('CANable is disconnected.')
        await this.StopCAN()
        const result = await this.#device.controlTransferIn(this.#setup(4), 40)
        if (result.status !== 'ok' || result.data?.byteLength !== 40) throw new Error('Could not read CAN bit timing limits.')
        await this.#controlOut(1, bitTiming(result.data, bitRate, { recovery }))
        const flags = oneShot && (result.data.getUint32(0, true) & 8) ? 8 : 0
        await this.#controlOut(2, words(1, flags))
        this.#started = true
    }

    async StopCAN() {
        this.#started = false
        await Promise.allSettled([...this.#writes])
        if (this.#device?.opened) await this.#controlOut(2, words(0, 0))
        this._ClearReceiveBuffer()
    }

    async #read() {
        const device = this.#device
        const submit = () => device.transferIn(this.#input.endpointNumber, this.#input.packetSize)
            .then(result => ({ result }), error => ({ error }))
        // Keep the USB endpoint serviced while JavaScript reassembles ISO-TP.
        // Process completions in submission order, preserving CAN frame order.
        const reads = Array.from({ length: readsInFlight }, submit)
        try {
            while (!this.#closing && device.opened) {
                const { result, error } = await reads.shift()
                if (this.#closing || !device.opened) break
                if (error) throw error
                if (result.status !== 'ok') throw new Error('CANable USB receive failed.')
                reads.push(submit())
                if (!this.#started || !result.data?.byteLength) continue
                if (result.data.byteLength < frameSize) throw new Error('Incomplete gs_usb frame.')
                const bytes = new Uint8Array(result.data.buffer, result.data.byteOffset, frameSize)
                if (bytes[10] & 1) throw new Error('CANable receive queue overflow.')
                this._ReceiveData(bytes)
            }
        } catch (error) {
            if (!this.#closing) this.lastError = error
        }
    }

    #pumpWrites() {
        while (this.#activeWrites < writesInFlight && this.#writeQueue.length) {
            const { bytes, resolve, reject } = this.#writeQueue.shift()
            if (this.lastError) {
                reject(this.lastError)
                continue
            }
            this.#activeWrites++
            Promise.resolve().then(() => this.#device.transferOut(this.#output.endpointNumber, bytes)).then(result => {
                if (result.status !== 'ok' || result.bytesWritten !== bytes.length)
                    throw new Error('CANable USB transmit failed.')
                resolve()
            }).catch(error => {
                this.lastError = error
                reject(error)
            }).finally(() => {
                this.#activeWrites--
                this.#pumpWrites()
            })
        }
    }

    async Send(data) {
        if (!this.Ready() || !this.#started) throw new Error('CANable CAN channel is unavailable.')
        const bytes = this._Bytes(data).slice()
        if (bytes.length !== frameSize) throw new Error('Invalid gs_usb frame length.')
        const write = new Promise((resolve, reject) => this.#writeQueue.push({ bytes, resolve, reject }))
        this.#writes.add(write)
        write.then(() => this.#writes.delete(write), () => this.#writes.delete(write))
        this.#pumpWrites()
        return write
    }

    async Close() {
        this.#closing = true
        try {
            try { await this.StopCAN() }
            finally {
                if (this.#device?.opened) await this.#device.close()
                await this.#reading
            }
        } finally {
            this.#device = undefined
            this.#closing = false
            this._ClearReceiveBuffer()
        }
    }
}
