import test from 'node:test'
import assert from 'node:assert/strict'
import { API } from '../src/serial-platform.js'
import { StockLoader, KernelLoader } from './stock-loader.js'
import GSUSB, { bitTiming, gsUsbFilter } from '../src/CommunicationService/CommunicationService_GSUSB.js'

function timingLimits(clock = 170000000) {
    const words = new Uint32Array([0, clock, 2, 256, 2, 128, 128, 1, 512, 1])
    return new DataView(words.buffer)
}

test('gs_usb uses exact adapter bit timing including non-SLCAN CAN rates', async () => {
    globalThis.document = { baseURI: new URL('../dist/', import.meta.url).href }
    for (const rate of [100000, 200000, 250000, 400000, 500000, 1000000]) {
        const timing = await bitTiming(timingLimits(), rate)
        const [prop, seg1, seg2, sjw, prescaler] = new Uint32Array(timing.buffer)
        assert.equal(170000000 / ((1 + prop + seg1 + seg2) * prescaler), rate)
        assert.ok(sjw <= seg2 && sjw <= seg1)
        if (rate === 500000) assert.ok(sjw > 1)
    }
    for (const rate of [100000, 200000, 400000]) {
        const [prop, seg1, seg2, sjw, prescaler] = new Uint32Array((await bitTiming(timingLimits(), rate, { recovery: true })).buffer)
        const quanta = 1 + prop + seg1 + seg2
        assert.equal(170000000 / (quanta * prescaler), rate)
        assert.ok(Math.abs((1 + prop + seg1) / quanta - 0.8) < 0.01)
        assert.ok(Math.abs(sjw / quanta - 0.15) < 0.02)
    }
    await assert.rejects(bitTiming(timingLimits(), 123456), /cannot configure/)
    delete globalThis.document
})

class USBAdapter {
    vendorId = gsUsbFilter.vendorId
    productId = gsUsbFilter.productId
    opened = false
    configuration = { interfaces: [{ interfaceNumber: 0, alternate: { interfaceClass: 255, endpoints: [
        { direction: 'in', endpointNumber: 1, type: 'bulk', packetSize: 32 },
        { direction: 'out', endpointNumber: 2, type: 'bulk', packetSize: 32 }
    ] } }] }
    controls = []
    frames = []
    pending = []
    queued = []
    maximumPending = 0
    upload = Uint8Array.from({ length: 4095 }, (_, index) => index === 0 ? 0x76 : index === 1 ? 1 : index & 255)
    uploadOffset = 0
    sequence = 1
    flowControls = 0
    async open() { this.opened = true }
    async claimInterface(number) { assert.equal(number, 0) }
    async close() {
        this.opened = false
        for (const resolve of this.pending.splice(0)) resolve({ status: 'stall' })
    }
    async controlTransferOut(setup, bytes) {
        this.controls.push([setup.request, bytes.slice()])
        return { status: 'ok', bytesWritten: bytes.length }
    }
    async controlTransferIn(setup, length) {
        assert.equal(setup.request, 4)
        assert.equal(length, 40)
        return { status: 'ok', data: timingLimits() }
    }
    transferIn(endpoint, size) {
        assert.equal(endpoint, 1)
        assert.equal(size, 32)
        return new Promise(resolve => {
            if (this.queued.length) resolve(this.queued.shift())
            else {
                this.pending.push(resolve)
                this.maximumPending = Math.max(this.maximumPending, this.pending.length)
            }
        })
    }
    receive(bytes) {
        const result = { status: 'ok', data: new DataView(bytes.buffer) }
        const resolve = this.pending.shift()
        if (resolve) resolve(result)
        else this.queued.push(result)
    }
    receiveCAN(data, id = 0x7E8) {
        const response = new Uint8Array(20)
        const view = new DataView(response.buffer)
        view.setUint32(0, 0xFFFFFFFF, true)
        view.setUint32(4, id, true)
        response[8] = data.length
        response.set(data, 12)
        this.receive(response)
    }
    echo(bytes) { this.receive(bytes.slice()) }
    async transferOut(endpoint, bytes) {
        assert.equal(endpoint, 2)
        assert.equal(bytes.length, 20)
        const frame = new DataView(bytes.buffer, bytes.byteOffset, 20)
        assert.equal(frame.getUint32(4, true), 0x7E0)
        this.frames.push(bytes.slice())
        this.echo(bytes) // gs_usb transmit echo
        if (this.loader?.receive(bytes.slice(12, 12 + bytes[8]), data => this.receiveCAN(data)))
            return { status: 'ok', bytesWritten: bytes.length }
        if (bytes[12] === 2 && bytes[13] === 0x3E && bytes[14] === 0) {
            this.receiveCAN([2, 0x7E, 0])
        } else if (bytes[12] === 2 && bytes[13] === 0x36 && bytes[14] === 1) {
            this.uploadOffset = 6
            this.receiveCAN([0x1F, 0xFF, ...this.upload.slice(0, 6)])
        } else if (bytes[12] === 0x30 && this.uploadOffset < this.upload.length) {
            // The legacy CANable has only 64 shared USB/CAN buffers.
            // The host must request a bounded burst and replenish flow control.
            assert.ok(bytes[13] > 0 && bytes[13] <= 16)
            this.flowControls++
            for (let i = 0; i < bytes[13] && this.uploadOffset < this.upload.length; i++) {
                const chunk = this.upload.slice(this.uploadOffset, this.uploadOffset + 7)
                const frame = [0x20 | this.sequence, ...chunk]
                this.receiveCAN(frame)
                // Reproduce the repeated consecutive frames captured on the E78.
                if (i === 5 || i === bytes[13] - 1) this.receiveCAN(frame)
                this.uploadOffset += chunk.length
                this.sequence = (this.sequence + 1) & 15
            }
        }
        return { status: 'ok', bytesWritten: bytes.length }
    }
}

class DelayedUSBAdapter extends USBAdapter {
    activeWrites = 0
    maximumActiveWrites = 0
    pendingEchoes = 0
    maximumPendingEchoes = 0

    async transferOut(endpoint, bytes) {
        this.activeWrites++
        this.maximumActiveWrites = Math.max(this.maximumActiveWrites, this.activeWrites)
        await new Promise(resolve => setImmediate(resolve))
        try { return await super.transferOut(endpoint, bytes) }
        finally { this.activeWrites-- }
    }

    echo(bytes) {
        const multiFrame = (bytes[12] >> 4) === 1 || (bytes[12] >> 4) === 2
        if (multiFrame) {
            this.pendingEchoes++
            this.maximumPendingEchoes = Math.max(this.maximumPendingEchoes, this.pendingEchoes)
        }
        // The ECU can answer before the adapter's transmit echo arrives.
        setImmediate(() => {
            if (multiFrame) this.pendingEchoes--
            super.echo(bytes)
        })
    }
}

test('WebUSB gs_usb runs UDS through actual ISO-TP and ECUService WASM', async () => {
    const device = new DelayedUSBAdapter()
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { usb: {
        getDevices: async () => [device]
    } } })
    globalThis.document = { baseURI: new URL('../dist/', import.meta.url).href }
    const transport = new GSUSB()
    transport.Send = () => assert.fail('ISO-TP should send directly through the native USB transport')
    try {
        await transport.Connect()
        const api = new API({ type: 'E78', transport })
        try {
            await api.ready
            assert.equal((await api.uds.TesterPresent()).status, 'Ok')
            assert.equal(device.frames.length, 1)
            assert.deepEqual(device.frames[0].slice(12, 15), Uint8Array.of(2, 0x3E, 0))
            const response = await api.uds.Request({ service: 0x36, payload: [1] })
            assert.deepEqual(response.payload, device.upload.slice(1))
            assert.ok(device.flowControls > 1)
            assert.ok(device.maximumPending >= 16)
            const stock = new StockLoader()
            stock.blockSize = 7
            device.loader = stock
            const ram = Uint8Array.from({ length: 2042 }, (_, i) => i & 255)
            await api.ecu.WriteMemory({ address: 0x40014000, data: ram })
            assert.deepEqual(stock.downloads, [2048])
            assert.equal(stock.writes.length, 1)
            assert.deepEqual(stock.writes[0].slice(0, 6), Uint8Array.of(0x36, 0, 0x40, 1, 0x40, 0))
            assert.deepEqual(stock.writes[0].slice(6), ram)
            assert.equal(stock.maximumMessageSize, 2048)
            assert.ok(device.maximumPendingEchoes <= 10)
            assert.ok(device.maximumActiveWrites >= 7 && device.maximumActiveWrites <= 10)
            const block = (await api.uds.GetFlashLayout()).blocks[0]
            const binary = Uint8Array.from({ length: block.length }, (_, i) => i & 255)
            const kernel = new KernelLoader()
            kernel.dropFirstTransferResponse = true
            device.loader = kernel
            const result = await api.FlashBlock({ blockId: block.id, address: block.address, data: binary })
            assert.equal(result.bytes, binary.length)
            assert.equal(result.retries, 1)
            assert.equal(result.diagnostics.services['0x36'].missing, 1)
            assert.ok(result.diagnostics.slowest[0].elapsedMs >= 1900)
            assert.ok(result.diagnostics.slowest[0].elapsedMs < 4000)
            assert.equal(result.diagnostics.slowest[0].sentFrames, 572)
            assert.equal(kernel.maximumMessageSize, 4002)
            assert.equal(device.maximumPendingEchoes, 10)
            assert.equal(device.maximumActiveWrites, 10)
            assert.deepEqual(Uint8Array.from(kernel.writes.flatMap(write => Array.from(write))), binary)

        } finally {
            await api.Close()
        }
        assert.deepEqual(device.controls.map(([request]) => request), [0, 2, 1, 2, 2])
        assert.ok(transport.Ready())
    } finally {
        await transport.Close()
        if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator)
        else delete globalThis.navigator
        delete globalThis.document
    }
})

class BAMAdapter extends USBAdapter {
    rates = []
    samplePoints = []
    sblBytes = 0
    streamFrames = 0
    kernelReady = false
    passwordFrames = 0
    wakeFrames = 0

    constructor({ failure, adapterEcho = true } = {}) {
        super()
        this.failure = failure
        this.adapterEcho = adapterEcho
    }

    async controlTransferOut(setup, bytes) {
        if (setup.request === 1) {
            const [prop, seg1, seg2, , prescaler] = new Uint32Array(bytes.buffer, bytes.byteOffset, 5)
            this.rates.push(170000000 / ((1 + prop + seg1 + seg2) * prescaler))
            this.samplePoints.push((1 + prop + seg1) / (1 + prop + seg1 + seg2))
        }
        return super.controlTransferOut(setup, bytes)
    }

    async transferOut(endpoint, bytes) {
        assert.equal(endpoint, 2)
        const frame = new DataView(bytes.buffer, bytes.byteOffset, 20)
        const id = frame.getUint32(4, true)
        const data = bytes.slice(12, 12 + bytes[8])
        this.frames.push(bytes.slice())
        // Firmware transmit echo indicates enqueue, not confirmed CAN transmission.
        if (id === 0x7E0 || this.adapterEcho) this.receive(bytes.slice())
        if (id === 0) this.wakeFrames++
        if (id === 0x7E0 && data[0] === 3 && data[1] === 0x22) {
            if (this.kernelReady) this.receiveCAN([7, 0x62, 0xF1, 0xA0, 0x4D, 0x50, 0x4B, 1])
        } else if (id === 0x11 && !this.sblSize) {
            this.passwordFrames++
            if (this.failure !== 'no-ecu-echo')
                this.receiveCAN(this.failure === 'mismatch' ? Uint8Array.of(0, ...data.slice(1)) : data, 1)
        } else if (id === 0x12) {
            const header = new DataView(data.buffer, data.byteOffset, data.length)
            this.sblAddress = header.getUint32(0)
            this.sblSize = header.getUint32(4) & 0x7FFFFFFF
            assert.ok(header.getUint32(4) & 0x80000000)
            this.receiveCAN(data, 2)
        } else if (id === 0x13) {
            this.sblBytes += data.length
            this.receiveCAN(data, 3)
        } else if (id === 0x11 && this.sblSize) {
            assert.equal(this.sblBytes, this.sblSize)
            this.streamFrames++
            this.receiveCAN(data, 0x31)
            if (this.streamFrames === (0xC000 + 200) / 8) this.kernelReady = true
        }
        return { status: 'ok', bytesWritten: bytes.length }
    }
}

async function withBAMAdapter(device, action, options = {}) {
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { usb: {
        getDevices: async () => [device]
    } } })
    globalThis.document = { baseURI: new URL('../dist/', import.meta.url).href }
    const transport = new GSUSB()
    try {
        await transport.Connect()
        const api = new API({ type: 'E78', transport, mode: 'bam', bamBookE: true, baudRate: 200000,
            shadowPassword: '12345678ABCDEF01', ...options })
        try {
            await api.ready
            await action(api)
        } finally {
            await api.Close()
        }
    } finally {
        await transport.Close()
        if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator)
        else delete globalThis.navigator
        delete globalThis.document
    }
}

test('CANable Book E recovery advances only on ECU echoes and switches to kernel CAN rate', async () => {
    const device = new BAMAdapter({ adapterEcho: false })
    await withBAMAdapter(device, async api => {
        assert.equal((await api.ecu.ProbeKernel()).running, false)
        const result = await api.LoadBookEKernel(Uint8Array.of(1, 2, 3, 4))
        assert.equal(result.complete, true)
        assert.equal(result.frames, (0xC000 + 200) / 8)
        assert.equal(result.sblEchoedFrames, result.frames)
        assert.equal(device.sblAddress, 0x40013000)
        assert.deepEqual(device.rates, [200000, 500000])
        assert.equal(device.samplePoints[0], 0.8)
        assert.equal((await api.ecu.ProbeKernel()).running, true)
    })
})

for (const failure of ['mismatch', 'no-ecu-echo']) {
    test(`CANable BAM aborts on ${failure} even when its own transmit echo is received`, async () => {
        const device = new BAMAdapter({ failure })
        await withBAMAdapter(device, async api => {
            await assert.rejects(api.LoadBookEKernel(Uint8Array.of(1, 2, 3, 4)), /echo mismatch|echo timeout/)
            assert.equal(device.passwordFrames, 1)
            assert.equal(device.sblBytes, 0)
            assert.equal(device.streamFrames, 0)
            assert.deepEqual(device.rates, [200000])
        })
    })
}

test('GPEC2A autobaud wakes at 200 kbit/s and clears queued wake before password', async () => {
    const device = new BAMAdapter({ failure: 'no-ecu-echo' })
    await withBAMAdapter(device, async api => {
        assert.equal((await api.ecu.ProbeKernel()).running, false)
        await assert.rejects(api.LoadBookEKernel(Uint8Array.of(1, 2, 3, 4)), /echo timeout/)
        assert.equal(device.wakeFrames, 1)
        assert.equal(device.passwordFrames, 1)
        assert.deepEqual(device.rates, [200000, 200000])
        assert.ok(device.frames.every(frame => new DataView(frame.buffer).getUint32(4, true) !== 0x7E0))
    }, { type: 'GPEC2A', bamAutobaud: true })
})

test('E92 can fall back to 100 kbit/s only on the initial password echo timeout', async () => {
    const device = new BAMAdapter({ failure: 'no-ecu-echo' })
    await withBAMAdapter(device, async api => {
        await assert.rejects(api.LoadBookEKernel(Uint8Array.of(1, 2, 3, 4)),
            error => error.recoveryBaudFallback === true)
    }, { type: 'E92' })
})
