import test from 'node:test'
import assert from 'node:assert/strict'
import { API } from '../src/serial-platform.js'
import { StockLoader, KernelLoader } from './stock-loader.js'
import ICommunicationService from '../src/CommunicationService/ICommunicationService.js'

class Adapter extends ICommunicationService {
    commands = []
    async Connect() {}
    async Close() {}
    async Send(bytes) {
        const command = new TextDecoder().decode(bytes)
        this.commands.push(command)
        // A single-frame UDS TesterPresent response completes the actual
        // WASM ISO-TP receive and suspended ECUService request.
        if (command.startsWith('t7E0') && command.includes('023E00'))
            setTimeout(() => this._ReceiveData(new TextEncoder().encode('t7E83027E00\r')), 1)
        if (command.startsWith('t7E0') && command.includes('0423110101'))
            setTimeout(() => this._ReceiveData(new TextEncoder().encode('t7E83026342\r')), 1)
    }
}
test('SLCAN sends UDS through WebAssembly and preserves the serial connection across ECU sessions', async () => {
    globalThis.document = { baseURI: new URL('../dist/', import.meta.url).href }
    const transport = new Adapter()
    const api = new API({ type: 'E78', transport })
    try {
        await api.ready
        assert.equal((await api.uds.TesterPresent()).status, 'Ok')
        assert.equal(transport.commands[0], 'C\rS6\rO\r')
        assert.ok(transport.commands.some(command => command.includes('023E00')))
        const result = await api.uds.ReadMemoryByAddress({ address: 1, size: 1, addressLength: 1, sizeLength: 1 })
        assert.deepEqual(result.payload, Uint8Array.of(0x42))
    } finally {
        await api.Close()
    }
    const next = new API({ type: 'E78', transport })
    try {
        await next.ready
        assert.equal((await next.uds.TesterPresent()).status, 'Ok')
    } finally {
        await next.Close()
        delete globalThis.document
    }
})

test('SLCAN stock and kernel messages stay within the 64-frame transmit queue', async () => {
    globalThis.document = { baseURI: new URL('../dist/', import.meta.url).href }
    const stock = new StockLoader()
    let loader = stock
    class StockAdapter extends Adapter {
        async Send(bytes) {
            const command = new TextDecoder().decode(bytes)
            if (!command.startsWith('t7E0')) return
            const frame = Uint8Array.from(command.slice(5, -1).match(/../g), hex => parseInt(hex, 16))
            loader.receive(frame, response => {
                const hex = Array.from(response, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase()
                setTimeout(() => this._ReceiveData(new TextEncoder().encode(`t7E8${response.length}${hex}\r`)), 1)
            })
        }
    }
    const api = new API({ type: 'E78', transport: new StockAdapter() })
    try {
        await api.ready
        const ram = Uint8Array.from({ length: 2042 }, (_, i) => i & 255)
        const address = 0x40014000
        await api.ecu.WriteMemory({ address, data: ram })
        assert.deepEqual(stock.downloads, [320, 438, 438, 438, 438])
        assert.deepEqual(stock.writes.map(write => write.length), stock.downloads)
        const offsets = [1728, 1296, 864, 432, 0]
        for (const [i, write] of stock.writes.entries()) {
            const view = new DataView(write.buffer)
            assert.equal(view.getUint32(2), address + offsets[i])
            assert.deepEqual(write.slice(6), ram.slice(offsets[i], offsets[i] + write.length - 6))
        }
        assert.equal(stock.maximumMessageSize, 438)
        assert.equal(stock.maximumFrameCount, 63)
        const block = (await api.uds.GetFlashLayout()).blocks[0]
        const binary = Uint8Array.from({ length: block.length }, (_, i) => i & 255)
        const kernel = new KernelLoader()
        loader = kernel
        assert.equal((await api.FlashBlock({ blockId: block.id, address: block.address, data: binary })).bytes, binary.length)
        assert.equal(kernel.maximumMessageSize, 434)
        assert.equal(kernel.maximumFrameCount, 63)
        assert.deepEqual(Uint8Array.from(kernel.writes.flatMap(write => Array.from(write))), binary)
    } finally {
        await api.Close()
        delete globalThis.document
    }
})
