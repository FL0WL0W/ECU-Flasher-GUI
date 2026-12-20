import test from 'node:test'
import assert from 'node:assert/strict'
import { API } from '../src/serial-platform.js'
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
