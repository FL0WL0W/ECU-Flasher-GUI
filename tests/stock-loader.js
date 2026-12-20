import assert from 'node:assert/strict'

// Reassemble outgoing classic CAN frames to check real WASM ISO-TP messages.
class RequestReceiver {
    pending = []
    nextSequence = 1
    expected = 0
    frames = 0
    maximumFrameCount = 0
    maximumMessageSize = 0
    blockSize = 0
    remainingInBlock = 0

    complete(payload, respond) {
        this.maximumFrameCount = Math.max(this.maximumFrameCount, this.frames)
        this.maximumMessageSize = Math.max(this.maximumMessageSize, payload.length)
        this.handle(payload, respond)
    }

    receive(frame, respond) {
        const kind = frame[0] >> 4
        if (kind === 0 && (frame[0] & 15) <= 7) {
            this.frames = 1
            this.complete(frame.slice(1, 1 + (frame[0] & 15)), respond)
            return true
        }
        if (kind === 1) {
            this.expected = ((frame[0] & 0x0F) << 8) | frame[1]
            this.pending = Array.from(frame.slice(2))
            this.nextSequence = 1
            this.frames = 1
            this.remainingInBlock = this.blockSize
            respond([0x30, this.blockSize, 0])
            return true
        }
        if (kind === 2 && this.expected) {
            assert.equal(frame[0] & 15, this.nextSequence)
            this.nextSequence = (this.nextSequence + 1) & 15
            this.frames++
            if (this.blockSize) assert.ok(this.remainingInBlock-- > 0)
            this.pending.push(...frame.slice(1))
            if (this.pending.length >= this.expected) {
                const payload = Uint8Array.from(this.pending.slice(0, this.expected))
                this.expected = 0
                this.complete(payload, respond)
            } else if (this.blockSize && this.remainingInBlock === 0) {
                this.remainingInBlock = this.blockSize
                respond([0x30, this.blockSize, 0])
            }
            return true
        }
        return false
    }
}

export class StockLoader extends RequestReceiver {
    downloads = []
    writes = []

    handle(payload, respond) {
        if (payload[0] === 0x34) {
            assert.equal(payload.length, 5)
            this.downloads.push((payload[2] << 16) | (payload[3] << 8) | payload[4])
            respond([1, 0x74])
        } else if (payload[0] === 0x36) {
            this.writes.push(payload)
            respond([1, 0x76])
        } else assert.fail('Unexpected stock loader service')
    }
}

// Simulate the programming kernel, including an uncompressed download fallback.
export class KernelLoader extends RequestReceiver {
    writes = []
    sequence = 1

    handle(payload, respond) {
        if (payload[0] === 0x31) {
            assert.equal(payload.length, 5)
            respond([6, 0x71, 1, 0xff, 1, payload[4], 2])
        } else if (payload[0] === 0x34) {
            assert.equal(payload.length, 11)
            if (payload[1] === 0x10) respond([3, 0x7f, 0x34, 0x31])
            else respond([4, 0x74, 0x20, 0x0f, 0xff])
        } else if (payload[0] === 0x36) {
            if (this.unacknowledgedSequence === payload[1]) {
                this.unacknowledgedSequence = undefined
                respond([2, 0x76, payload[1]])
                return
            }
            assert.equal(payload[1], this.sequence)
            this.sequence = (this.sequence + 1) & 255
            this.writes.push(payload.slice(2))
            if (this.dropFirstTransferResponse) {
                this.dropFirstTransferResponse = false
                this.unacknowledgedSequence = payload[1]
                return
            }
            respond([2, 0x76, payload[1]])
        } else if (payload[0] === 0x37) {
            respond([1, 0x77])
        } else assert.fail('Unexpected programming kernel service')
    }
}
