import assert from 'node:assert/strict'

// Minimal stock RAM loader for testing actual outgoing ISO-TP frames.
export class StockLoader {
    downloads = []
    writes = []
    pending = []
    nextSequence = 1
    expected = 0

    receive(frame, respond) {
        if (frame[0] === 5 && frame[1] === 0x34) {
            this.downloads.push((frame[3] << 16) | (frame[4] << 8) | frame[5])
            respond([1, 0x74])
            return true
        }
        if ((frame[0] >> 4) === 1 && frame[2] === 0x36) {
            this.expected = ((frame[0] & 0x0F) << 8) | frame[1]
            this.pending = Array.from(frame.slice(2))
            this.nextSequence = 1
            respond([0x30, 0, 0])
            return true
        }
        if ((frame[0] >> 4) === 2 && this.expected) {
            assert.equal(frame[0] & 15, this.nextSequence)
            this.nextSequence = (this.nextSequence + 1) & 15
            this.pending.push(...frame.slice(1))
            if (this.pending.length >= this.expected) {
                this.writes.push(Uint8Array.from(this.pending.slice(0, this.expected)))
                this.expected = 0
                respond([1, 0x76])
            }
            return true
        }
        return false
    }
}
