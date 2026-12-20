import test from 'node:test'
import assert from 'node:assert/strict'
import { hash, readFirmware } from '../src/flash.js'
import { PROFILES } from '../src/profiles.js'

const kernel = new Uint8Array(4200).fill(0x55)
const kernelMetadata = { path: 'kernels/test.bin', size: kernel.length, sha256: hash(kernel) }
const fetchImpl = async () => new Response(kernel)
function device(type, failure) {
    const events = [], sequences = [], writes = [], image = new Uint8Array(PROFILES[type].imageSize)
    for (let i = 0; i < image.length; i++) image[i] = i % 251
    let offset = 0, exitCount = 0
    const api = {
        ready: Promise.resolve(),
        Close: async () => { events.push('close'); if (failure === 'close') throw new Error('close failed') },
        ecu: {
            ProbeKernel: async () => ({ running: false }),
            UnlockECU: async () => { events.push('unlock') },
            SuppressBroadcastMessages: async () => { events.push('suppress') },
            EnableProgrammingMode: async () => { events.push('program') },
            WriteMemory: async ({ address, data }) => {
                assert.ok(address >= PROFILES[type].kernelAddress)
                assert.ok(address + data.length <= PROFILES[type].kernelAddress + PROFILES[type].kernelMaxSize)
                writes.push({ address, data: data.slice() }); events.push('ram')
            },
            ExecuteMemory: async ({ address }) => { assert.equal(address, PROFILES[type].kernelAddress); events.push('execute') }
        },
        uds: {
            RequestUpload: async params => {
                assert.equal(events.at(-1), 'execute')
                assert.deepEqual(params, { address: PROFILES[type].readAddress ?? 0, size: image.length, dataFormatIdentifier: 0 })
                events.push('upload')
            },
            TransferData: async ({ blockSequenceCounter }) => {
                sequences.push(blockSequenceCounter)
                if (failure === 'transport') throw new Error('CAN timeout')
                if (failure === 'empty') return { payload: Uint8Array.of(blockSequenceCounter) }
                if (failure === 'sequence') return { payload: Uint8Array.of((blockSequenceCounter + 1) & 255, 1) }
                if (failure === 'oversized') return { payload: new Uint8Array(image.length + 2).fill(blockSequenceCounter) }
                const data = image.subarray(offset, offset + 4093)
                offset += data.length
                return { payload: Uint8Array.from([blockSequenceCounter, ...data]) }
            },
            RequestTransferExit: async () => {
                events.push('exit'); exitCount++
                if (failure === 'exit') throw new Error('exit failed')
                if (!failure) assert.equal(offset, image.length)
            }
        }
    }
    return { api, events, image, sequences, writes, get exitCount() { return exitCount } }
}
for (const type of ['E38', 'E39', 'E67', 'E78', 'E92']) test(`${type}: reads exact full image with rollover and closes before returning`, async () => {
    const d = device(type), progress = []
    const result = await readFirmware({ type, kernelMetadata: PROFILES[type].kernelRamSize ? { ...kernelMetadata, loadAddress: 0x240000, entryAddress: 0x240000, ramSize: 0x20000 } : kernelMetadata, fetchImpl, apiFactory: options => {
        assert.equal(options.type, type)
        assert.equal(options.baudRate, 500000)
        return d.api
    }, onProgress: p => progress.push(p), wait: async () => {} })
    const loaded = new Uint8Array(kernel.length)
    for (const write of d.writes) loaded.set(write.data, write.address - PROFILES[type].kernelAddress)
    assert.deepEqual(loaded, kernel)
    assert.equal(result.type, type)
    assert.deepEqual(result.image, d.image)
    assert.ok(Number.isFinite(Date.parse(result.savedAt)))
    assert.equal(d.sequences[0], 1)
    assert.equal(d.sequences[255], 0)
    assert.equal(d.sequences[256], 1)
    assert.equal(result.memory, 'firmware')
    assert.deepEqual(d.events.slice(-2), ['exit', 'close'])
    assert.equal(d.exitCount, 1)
    assert.equal(progress.at(-1).progress, 1)
    for (let i = 1; i < progress.length; i++) assert.ok(progress[i].progress >= progress[i - 1].progress)
    // The mock deliberately exposes no erase, FlashBlock or RequestDownload.
})
test('E38 reads 2 MiB of flash at zero while the kernel resides in 128 KiB of RAM', () => {
    assert.equal(PROFILES.E38.readAddress, 0)
    assert.equal(PROFILES.E38.imageSize, 0x200000)
    assert.equal(PROFILES.E38.kernelAddress, 0x240000)
    assert.equal(PROFILES.E38.kernelRamSize, 0x20000)
})
for (const failure of ['empty', 'sequence', 'oversized', 'transport', 'exit']) test(`${failure}: rejects read, attempts transfer cleanup, and closes`, async () => {
    const d = device('E78', failure), progress = []
    await assert.rejects(readFirmware({ type: 'E78', kernelMetadata, fetchImpl, apiFactory: () => d.api,
        onProgress: p => progress.push(p), wait: async () => {} }))
    assert.equal(d.events.at(-1), 'close')
    assert.ok(d.exitCount >= 1)
    assert.ok(progress.every(p => p.progress < 1))
})
test('bad ECU type or corrupt kernel does not open a session', async () => {
    let opened = false
    const options = { kernelMetadata, fetchImpl, apiFactory: () => { opened = true } }
    await assert.rejects(readFirmware({ ...options, type: 'GMCAN' }), /Select a supported ECU type/)
    await assert.rejects(readFirmware({ ...options, type: 'E78', kernelMetadata: { ...kernelMetadata, sha256: '0'.repeat(64) } }), /SHA-256/)
    assert.equal(opened, false)
})
test('session cleanup failure preserves the complete firmware for download', async () => {
    const d = device('E78', 'close'), progress = []
    const result = await readFirmware({ type: 'E78', kernelMetadata, fetchImpl, apiFactory: () => d.api,
        onProgress: p => progress.push(p), wait: async () => {} })
    assert.deepEqual(result.image, d.image)
    assert.match(progress.at(-1).message, /session cleanup failed/)
})

for (const address of [0x00800000, 0x003FC430]) test(`E38 rejects mismatched kernel RAM base ${address.toString(16)} before opening a session`, async () => {
    let opened = false
    await assert.rejects(readFirmware({ type: 'E38', kernelMetadata: {
        ...kernelMetadata, loadAddress: address, entryAddress: address, ramSize: 0x20000
    }, fetchImpl, apiFactory: () => { opened = true } }), /memory layout/)
    assert.equal(opened, false)
})

test('GPEC2A reads the full image over BAM at 200 kbit/s with autobaud using the entered password', async () => {
    const type = 'GPEC2A', d = device(type), rates = []
    d.api.LoadBookEKernel = async bytes => {
        assert.deepEqual(bytes, kernel)
        d.events.push('execute')
    }
    const bundle = new Uint8Array(kernel.length + 24)
    bundle.set(kernel, 12)
    const result = await readFirmware({ type, kernelMetadata: { ...kernelMetadata, offset: 12, initializesRamEcc: true },
        recoveryPassword: '0xfeedfacecafebeef', fetchImpl: async () => new Response(bundle), apiFactory: options => {
            assert.equal(options.mode, 'bam')
            assert.equal(options.bamBookE, true)
            assert.equal(options.bamAutobaud, true)
            assert.equal(options.shadowPassword, 'FEEDFACECAFEBEEF')
            rates.push(options.baudRate)
            return d.api
        } })
    assert.deepEqual(rates, [200000])
    assert.deepEqual(result.image, d.image)
    assert.deepEqual(d.events, ['execute', 'upload', 'exit', 'close'])
})

test('GPEC2A BAM upload failure does not fall back to another rate', async () => {
    const rates = []
    const failure = Object.assign(new Error('BAM upload failed'), { httpStatus: 502, stage: 'BAM SBL upload' })
    await assert.rejects(readFirmware({ type: 'GPEC2A', recoveryPassword: 'FEEDFACECAFEBEEF',
        kernelMetadata: { ...kernelMetadata, initializesRamEcc: true }, fetchImpl,
        apiFactory: ({ baudRate }) => {
            rates.push(baudRate)
            return { ecu: { ProbeKernel: async () => ({ running: false }) }, LoadBookEKernel: async () => { throw failure }, Close: async () => {} }
        } }), /BAM upload failed/)
    assert.deepEqual(rates, [200000])
})
