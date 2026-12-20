import test from 'node:test'
import assert from 'node:assert/strict'
import { API } from '../src/serial-platform.js'
import GSUSB, { bitTiming, gsUsbFilter } from '../src/CommunicationService/CommunicationService_GSUSB.js'

function timingLimits(clock = 170000000) {
    const words = new Uint32Array([0, clock, 2, 256, 2, 128, 128, 1, 512, 1])
    return new DataView(words.buffer)
}

test('gs_usb uses exact adapter bit timing including non-SLCAN CAN rates', () => {
    for (const rate of [100000, 200000, 250000, 400000, 500000, 1000000]) {
        const timing = bitTiming(timingLimits(), rate)
        const [prop, seg1, seg2, sjw, prescaler] = new Uint32Array(timing.buffer)
        assert.equal(170000000 / ((1 + prop + seg1 + seg2) * prescaler), rate)
        assert.ok(sjw <= seg2 && sjw <= seg1)
        if (rate === 500000) assert.ok(sjw > 1)
    }
    assert.throws(() => bitTiming(timingLimits(), 123456), /cannot configure/)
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
    receiveCAN(data) {
        const response = new Uint8Array(20)
        const view = new DataView(response.buffer)
        view.setUint32(0, 0xFFFFFFFF, true)
        view.setUint32(4, 0x7E8, true)
        response[8] = data.length
        response.set(data, 12)
        this.receive(response)
    }
    async transferOut(endpoint, bytes) {
        assert.equal(endpoint, 2)
        assert.equal(bytes.length, 20)
        const frame = new DataView(bytes.buffer, bytes.byteOffset, 20)
        assert.equal(frame.getUint32(4, true), 0x7E0)
        this.frames.push(bytes.slice())
        this.receive(bytes.slice()) // gs_usb transmit echo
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

test('WebUSB gs_usb runs UDS through actual ISO-TP and ECUService WASM', async () => {
    const device = new USBAdapter()
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { usb: {
        getDevices: async () => [device]
    } } })
    globalThis.document = { baseURI: new URL('../dist/', import.meta.url).href }
    const transport = new GSUSB()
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
