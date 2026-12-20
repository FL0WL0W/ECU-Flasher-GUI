import test from 'node:test'
import assert from 'node:assert/strict'
import { APIError, fromHex } from '../src/api.js'
import { PROFILES, validateImage } from '../src/profiles.js'
import { flashFirmware, hash, kernelWriteChunks, loadKernel, planFlash, validateBlockMap } from '../src/flash.js'

const storage = () => { const values = new Map(); return { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v) } }
const kernel = new Uint8Array(4200).fill(0x55)
const metadata = { path: 'kernels/test.bin', size: kernel.length, sha256: hash(kernel) }
const kernelFetch = async () => new Response(kernel)
function device(type, { programmingTimeout = true, failWrite = false, corruptShadow = false, badVerification = false, matches = false } = {}) {
    const profile = PROFILES[type], events = []
    const image = new Uint8Array(profile.imageSize)
    for (let i = 0; i < image.length; ++i) image[i] = i % 251
    for (const [start, length] of profile.eccHoles) image.fill(255, start, start + length)
    const current = image.slice(); if (!matches) { current[0] ^= 1; current[0x20000] ^= 1 }
    const shadow = new Uint8Array(profile.shadow?.length ?? 0).fill(0xA5)
    if (profile.shadow) shadow.set([1, 2, 3, 4, 5, 6, 7, 8], profile.shadow.passwordOffset)
    let mode, readOffset = 0, maps = 0, hasBackup = false, transferCount = 0
    let address = 0
    const sizes = profile.kernelRamSize
        ? [...Array(8).fill(0x2000), ...Array(30).fill(0x10000), ...Array(8).fill(0x2000)]
        : profile.imageSize === 0x300000
            ? [0x4000, 0xc000, 0xc000, 0x4000, 0x10000, 0x10000, ...Array(22).fill(0x20000)]
            : [...Array(8).fill(0x4000), 0x10000, 0x10000, 0x20000, 0x20000,
                0x40000, 0x40000, ...Array(6).fill(0x80000)]
    const regions = sizes.map((length, id) => {
        const block = { id, address, length }
        address += length
        return block
    })
    const blockMap = () => regions.map(block => ({ ...block, sha256: hash(planFlashBytes(current, block, profile)) }))
    const api = {
        ready: Promise.resolve(),
        Close: async () => { events.push('close') },
        FlashBlock: async ({ blockId, address, data }) => {
            assert.equal(hasBackup, Boolean(profile.shadow))
            assert.equal(events.filter(e => e === 'map' || e === 'layout').length, 1)
            const block = regions.find(b => b.id === blockId)
            assert.equal(address, block.address); assert.equal(data.length, block.length)
            assert.deepEqual(data, image.subarray(address, address + data.length))
            events.push(['erase', blockId]); events.push(['binary-stream', blockId, data.length])
            current.fill(255, address, address + data.length)
            current.set(data, address)
            const transfers = Math.ceil(data.length / 4000)
            transferCount += transfers
            return { bytes: data.length, transfers, durationMs: 10, compressed: true }
        },
        ecu: {
            ProbeKernel: async () => ({ running: false }),
            UnlockECU: async () => { events.push('unlock') },
            SuppressBroadcastMessages: async ({ suppress }) => { assert.equal(suppress, true); events.push('suppress') },
            EnableProgrammingMode: async () => { assert.ok(events.includes('suppress')); events.push('program'); if (programmingTimeout) throw new APIError('timeout', { errorCode: 2, httpStatus: 504 }) },
            WriteMemory: async ({ address, data }) => { events.push(['ram', address, data.length]); if (failWrite) throw new Error('RAM failed') },
            ExecuteMemory: async () => { events.push('execute') }
        },
        uds: {
            RequestUpload: async ({ address, size, dataFormatIdentifier }) => {
                assert.ok(events.includes('execute')); assert.equal(address, profile.shadow.address)
                assert.equal(size, shadow.length); assert.equal(dataFormatIdentifier, 0)
                events.push('shadow'); mode = 'upload'
            },
            TransferData: async ({ blockSequenceCounter, data }) => {
                if (mode === 'upload') {
                    const bytes = shadow.subarray(readOffset, readOffset + 1000); readOffset += bytes.length
                    return { payload: Uint8Array.from([corruptShadow ? 0 : blockSequenceCounter, ...bytes]) }
                }
                throw new Error('Browser must stream complete blocks, not per-chunk TransferData')
            },
            RequestTransferExit: async () => { events.push(mode === 'upload' ? 'shadow-exit' : 'transfer-exit'); mode = null; return {} },
            GetFlashLayout: async () => { events.push('layout'); return { blocks: regions } },
            GetFlashBlockMap: async () => {
                assert.equal(hasBackup, Boolean(profile.shadow)); events.push('map'); maps++
                const blocks = blockMap()
                if (badVerification && maps > 1) blocks[0].sha256 = '0'.repeat(64)
                return { blocks }
            },
            QueueEraseFlashBlock: async () => { throw new Error('Erase belongs to the device stream') },
            RequestDownload: async () => { throw new Error('Download belongs to the device stream') }

        }
    }
    return { api, events, image, profile, blockMap, onBackup(backup) { hasBackup = true; events.push('backup'); assert.equal(backup.password, '0102030405060708') }, get transfers() { return transferCount } }
}
function planFlashBytes(image, block, profile) {
    const bytes = image.slice(block.address, block.address + block.length)
    for (const [a, n] of profile.eccHoles) if (a >= block.address && a < block.address + block.length) bytes.fill(255, a - block.address, a - block.address + n)
    return bytes
}
for (const type of ['E78', 'E92']) test(`${type}: full workflow backs up shadow before hashes/erase and verifies every block`, async () => {
    const d = device(type), saved = storage()
    const result = await flashFirmware({ type, image: d.image, kernelMetadata: metadata, fetchImpl: kernelFetch,
        apiFactory: () => d.api, storage: saved, onBackup: d.onBackup, wait: async () => {} })
    assert.equal(result.writtenBlocks, 2)
    assert.equal(result.backup.passwordAddress, 0x00FFFDD8)
    assert.equal(fromHex(result.backup.shadow).length, d.profile.shadow.length)
    assert.ok(d.events.indexOf('unlock') < d.events.indexOf('suppress'))
    assert.ok(d.events.indexOf('suppress') < d.events.indexOf('program'))
    assert.ok(d.events.indexOf('execute') < d.events.indexOf('shadow'))
    assert.ok(d.events.indexOf('backup') < d.events.indexOf('map'))
    assert.deepEqual(d.events.filter(e => Array.isArray(e) && e[0] === 'erase'), [['erase', type === 'E78' ? 4 : 8], ['erase', 0]])
    assert.equal(d.events.at(-1), 'close')
    assert.equal(d.events.filter(e => Array.isArray(e) && e[0] === 'binary-stream').length, 2)
    assert.ok(d.transfers > 0) // Native stream tests exercise counter rollover/backpressure
    assert.equal(JSON.parse(saved.getItem('ShadowPasswords'))[0], '0102030405060708')
})
test('invalid images and corrupt kernel stop before opening a session', async () => {
    let opened = false
    const options = { type: 'E78', image: new Uint8Array(12), kernelMetadata: metadata, fetchImpl: kernelFetch, apiFactory: () => { opened = true } }
    await assert.rejects(flashFirmware(options), /full 3 MiB/)
    await assert.rejects(flashFirmware({ ...options, image: new Uint8Array(0x300000), kernelMetadata: { ...metadata, sha256: '0'.repeat(64) } }), /SHA-256/)
    assert.equal(opened, false)
    assert.throws(() => validateImage('E92', new Uint8Array(0x300000)), /full 4 MiB/)
})
for (const scenario of ['ram', 'shadow', 'storage']) test(`${scenario} failure stops before block map and erase`, async () => {
    const d = device('E78', { failWrite: scenario === 'ram', corruptShadow: scenario === 'shadow' })
    const saved = scenario === 'storage' ? { getItem: () => null, setItem: () => { throw new Error('quota') } } : storage()
    await assert.rejects(flashFirmware({ type: 'E78', image: d.image, kernelMetadata: metadata, fetchImpl: kernelFetch,
        apiFactory: () => d.api, storage: saved, onBackup: d.onBackup, wait: async () => {} }))
    assert.equal(d.events.includes('map'), false)
    assert.equal(d.events.some(e => Array.isArray(e) && e[0] === 'erase'), false)
    assert.equal(d.events.at(-1), 'close')
    if (scenario === 'ram') assert.equal(d.events.includes('execute'), false)
})
test('hash verification mismatch reports failure and closes session', async () => {
    const d = device('E78', { badVerification: true })
    await assert.rejects(flashFirmware({ type: 'E78', image: d.image, kernelMetadata: metadata, fetchImpl: kernelFetch,
        apiFactory: () => d.api, storage: storage(), onBackup: d.onBackup, wait: async () => {} }), /Verification failed/)
    assert.equal(d.events.at(-1), 'close')
})
test('kernel writes preserve tail-first descending order; malformed maps rejected', () => {
    const chunks = kernelWriteChunks(new Uint8Array(32716), 0x40014000)
    assert.equal(chunks.length, 17); assert.equal(chunks[0].data.length, 44)
    assert.equal(chunks.at(-1).address, 0x40014000)
    assert.equal(chunks.reduce((sum, chunk) => sum + chunk.data.length, 0), 32716)
    assert.throws(() => validateBlockMap([{ id: 0, address: 1, length: 0x300000, sha256: '0'.repeat(64) }], PROFILES.E78), /does not match/)
    assert.throws(() => validateBlockMap([{ id: 0, address: 0, length: 0x20000, sha256: '0'.repeat(64) }], PROFILES.E78), /complete firmware/)
})

test('stock kernel loader uses one HTTP upload and execution operation when available', async () => {
    const d = device('E78')
    d.api.LoadStockKernel = async ({ address, data }) => {
        assert.equal(address, d.profile.kernelAddress)
        assert.equal(data, kernel)
        d.events.push('stream kernel')
    }
    d.api.ecu.WriteMemory = () => assert.fail('HTTP kernel stream must own RAM writes')
    d.api.ecu.ExecuteMemory = () => assert.fail('HTTP kernel stream must start the kernel')
    await loadKernel(d.api, d.profile, kernel, () => {}, async () => {})
    assert.equal(d.events.at(-1), 'stream kernel')
})

test('matching hashes skip erase and programming and still verify', async () => {
    const d = device('E92', { matches: true })
    const result = await flashFirmware({ type: 'E92', image: d.image, kernelMetadata: metadata, fetchImpl: kernelFetch,
        apiFactory: () => d.api, storage: storage(), onBackup: d.onBackup, wait: async () => {} })
    assert.equal(result.writtenBlocks, 0)
    assert.equal(result.skippedBlocks, 20)
    assert.equal(d.events.some(e => Array.isArray(e) && e[0] === 'erase'), false)
    assert.equal(d.events.filter(e => e === 'map').length, 2)
})

test('optional broadcast acknowledgment timeout does not prevent a confirmed RAM load', async () => {
    const d = device('E78')
    d.api.ecu.SuppressBroadcastMessages = async () => {
        d.events.push('suppress')
        throw new APIError('No acknowledgment', { errorCode: 2, httpStatus: 504 })
    }
    await loadKernel(d.api,d.profile,kernel,()=>{},async()=>{})
    assert.ok(d.events.indexOf('suppress') < d.events.indexOf('program'))
    assert.ok(d.events.includes('execute'))
})
test('broadcast rejection stops before programming mode or RAM loading', async () => {
    const d = device('E78')
    d.api.ecu.SuppressBroadcastMessages = async () => { throw new APIError('Rejected', { errorCode: 3 }) }
    await assert.rejects(loadKernel(d.api,d.profile,kernel,()=>{},async()=>{}),/Rejected/)
    assert.equal(d.events.includes('program'),false)
    assert.equal(d.events.includes('execute'),false)
})

for (const type of Object.keys(PROFILES).filter(type => !PROFILES[type].recoveryOnly)) test(`${type}: programming-session NRC 0x22 continues through RAM load and kernel execution`, async () => {
    const d = device(type)
    d.api.ecu.EnableProgrammingMode = async () => {
        d.events.push('program')
        throw new APIError('Conditions not correct', { errorCode: 3, requestService: 0x10, negativeResponseCode: 0x22 })
    }
    await loadKernel(d.api,d.profile,kernel,()=>{},async()=>assert.fail('No reset timeout to wait for'))
    assert.ok(d.events.indexOf('program') < d.events.findIndex(e => Array.isArray(e) && e[0] === 'ram'))
    assert.ok(d.events.includes('execute'))
})
for (const [service, nrc] of [[0x10,0x33],[0xA5,0x22]]) test(`programming rejection ${service.toString(16)}/${nrc.toString(16)} still stops before RAM loading`, async () => {
    const d = device('E78')
    d.api.ecu.EnableProgrammingMode = async () => {
        throw new APIError('Rejected', { errorCode: 3, requestService: service, negativeResponseCode: nrc })
    }
    await assert.rejects(loadKernel(d.api,d.profile,kernel,()=>{},async()=>{}),/Rejected/)
    assert.equal(d.events.some(e => Array.isArray(e) && e[0] === 'ram'),false)
    assert.equal(d.events.includes('execute'),false)
})
test('RAM failure after ignored programming-session NRC 0x22 still stops execution', async () => {
    const d = device('E78', { failWrite: true })
    d.api.ecu.EnableProgrammingMode = async () => {
        throw new APIError('Conditions not correct', { errorCode: 3, requestService: 0x10, negativeResponseCode: 0x22 })
    }
    await assert.rejects(loadKernel(d.api,d.profile,kernel,()=>{},async()=>{}),/RAM failed/)
    assert.equal(d.events.includes('execute'),false)
})

const e38Metadata = { ...metadata, loadAddress: 0x240000, entryAddress: 0x240000, ramSize: 0x20000 }
for (const type of Object.keys(PROFILES).filter(type => !PROFILES[type].recoveryOnly && type !== 'E39')) test(`${type}: forceWriteEntire writes every sector in descending order with no hash requests`, async () => {
    const d = device(type, { matches: true })
    d.api.uds.GetFlashBlockMap = async () => assert.fail('forceWriteEntire must skip hash requests')
    const result = await flashFirmware({ type, image: d.image, kernelMetadata: d.profile.kernelRamSize ? e38Metadata : metadata,
        fetchImpl: kernelFetch, apiFactory: () => d.api, storage: storage(), onBackup: d.onBackup,
        wait: async () => {}, forceWriteEntire: true })
    const blocks = d.profile.kernelRamSize ? 46 : d.profile.imageSize === 0x300000 ? 28 : 20
    assert.equal(result.writtenBlocks, blocks)
    assert.equal(result.skippedBlocks, 0)
    assert.deepEqual(d.events.filter(e => Array.isArray(e) && e[0] === 'erase'),
        Array.from({ length: blocks }, (_, i) => ['erase', blocks-1-i]))
    assert.equal(d.events.filter(e => e === 'layout').length, 1)
    if (d.profile.shadow) assert.ok(d.events.indexOf('backup') < d.events.findIndex(e => Array.isArray(e) && e[0] === 'erase'))
    assert.equal(d.events.at(-1), 'close')
})
for (const type of ['E39', 'E78', 'E92']) test(type + ': writes original ECC bytes and masks only for verification', async () => {
    const d = device(type, { matches: true })
    const [address, length] = d.profile.eccHoles[0]
    d.image.fill(0xA5, address, address + length)
    const map = d.blockMap()
    const plan = planFlash(d.image, map, d.profile)
    const [changed] = plan.filter(block => block.changed)
    assert.ok(changed)
    assert.equal(changed.sha256, hash(d.image.subarray(changed.block.address, changed.block.address + changed.block.length)))
    const result = await flashFirmware({ type, image: d.image, kernelMetadata: metadata,
        fetchImpl: kernelFetch, apiFactory: () => d.api, storage: storage(), onBackup: d.onBackup,
        wait: async () => {} })
    assert.equal(result.writtenBlocks, 1)
    assert.equal(result.skippedBlocks, map.length - 1)
    assert.deepEqual(d.events.filter(e => Array.isArray(e) && e[0] === 'erase'), [['erase', changed.block.id]])
    assert.equal(d.events.filter(e => e === 'map').length, 2)
    assert.equal(d.events.at(-1), 'close')
})
test('E38 flashes changed sectors with boot sectors last, verifies all 46, and requires no shadow backup', async () => {
    const d = device('E38')
    const result = await flashFirmware({ type: 'E38', image: d.image, kernelMetadata: e38Metadata,
        fetchImpl: kernelFetch, apiFactory: () => d.api, storage: undefined,
        onBackup: () => assert.fail('E38 has no shadow block'), wait: async () => {} })
    assert.equal(result.writtenBlocks, 2)
    assert.equal(result.skippedBlocks, 44)
    assert.equal(result.backup, undefined)
    assert.ok(d.events.indexOf('execute') < d.events.indexOf('map'))
    assert.equal(d.events.includes('shadow'), false)
    assert.deepEqual(d.events.filter(e => Array.isArray(e) && e[0] === 'erase'), [['erase', 9], ['erase', 0]])
    assert.equal(d.events.filter(e => e === 'map').length, 2)
    assert.equal(d.events.at(-1), 'close')
})
test('E38 rejects incomplete images and incorrect kernel layouts before opening a session', async () => {
    const options = { type: 'E38', image: new Uint8Array(0x200000), kernelMetadata: e38Metadata,
        fetchImpl: kernelFetch, apiFactory: () => assert.fail('must not open') }
    await assert.rejects(flashFirmware({ ...options, image: new Uint8Array(0x100000) }), /full 2 MiB/)
    await assert.rejects(flashFirmware({ ...options, kernelMetadata: { ...e38Metadata, entryAddress: 0 } }), /memory layout/)
})
test('E38 reports sector hash verification failures and closes the session', async () => {
    const d = device('E38', { badVerification: true })
    await assert.rejects(flashFirmware({ type: 'E38', image: d.image, kernelMetadata: e38Metadata,
        fetchImpl: kernelFetch, apiFactory: () => d.api, wait: async () => {} }), /Verification failed/)
    assert.equal(d.events.at(-1), 'close')
})

for (const type of ['E39', 'E78', 'E92', 'GPEC2A']) test(`${type}: recovery programs and verifies blocks after BAM`, async () => {
    const d = device(type, { programmingTimeout: false })
    const writes = []
    d.api.ecu.WriteMemory = async ({ address, data }) => { writes.push({ address, length: data.length }); return {} }
    d.api.LoadBookEKernel = async data => { writes.push({ length: data.length }); d.events.push('execute') }
    let options
    const result = await flashFirmware({ type, image: d.image, kernelMetadata: { ...metadata, initializesRamEcc: true },
        fetchImpl: kernelFetch, storage: storage(), apiFactory: value => { options = value; return d.api },
        onBackup: d.onBackup, ...(type === 'GPEC2A'
            ? { recoveryPassword: 'FEEDFACECAFEBEEF' }
            : { recoveryBackup: { type, password: 'FEEDFACECAFEBEEF' } }) })
    assert.equal(options.mode, 'bam')
    assert.equal(options.baudRate, type === 'E39' ? 400000 : 200000)
    assert.equal(Boolean(options.bamAutobaud), type === 'GPEC2A')
    assert.equal(options.bamBookE, true)
    assert.equal(options.shadowPassword, 'FEEDFACECAFEBEEF')
    assert.ok(!d.events.includes('unlock') && !d.events.includes('suppress') && !d.events.includes('program'))
    assert.deepEqual(writes, [{ length: kernel.length }])
    assert.equal(Boolean(result.backup), type !== 'GPEC2A')
    assert.equal(d.events.includes('shadow'), type !== 'GPEC2A')
    assert.ok(result.writtenBlocks > 0)
    assert.equal(d.events.filter(e => e === 'map').length, 2)
})
for (const [type, baud] of [['E39', 400000], ['E78', 200000]]) test(`${type} retries BAM and interrupted SBL streams at ${baud / 1000} kbit/s`, async () => {
    const d = device(type)
    const failures = [
        { stage: 'BAM SBL upload' },
        { stage: 'Book E kernel ready', frames: 2, sblEchoedFrames: 1 }
    ]
    const rates = []
    let closed = 0
    d.api.LoadBookEKernel = async () => d.events.push('execute')

    await flashFirmware({ type, image: d.image, kernelMetadata: { ...metadata, initializesRamEcc: true },
        fetchImpl: kernelFetch, storage: storage(), onBackup: d.onBackup,
        recoveryBackup: { type, password: 'FEEDFACECAFEBEEF' },
        apiFactory: options => {
            assert.equal(closed, rates.length)
            rates.push(options.baudRate)
            const failure = failures.shift()
            if (!failure) return d.api
            return {
                ready: Promise.resolve(),
                ecu: { ProbeKernel: async () => ({ running: false }) },
                LoadBookEKernel: async () => {
                    throw Object.assign(new Error('No echo'), { httpStatus: 502, ...failure })
                },
                Close: async () => { ++closed }
            }
        } })
    assert.deepEqual(rates, [baud, baud, baud])
    assert.ok(d.events.includes('map'))
})
test('E92 GUI opens a new 100 kbit/s session after a failed 200 kbit/s BAM upload', async () => {
    const d = device('E92')
    const rates = []
    let closedFirst = false
    d.api.LoadBookEKernel = async () => d.events.push('execute')
    await flashFirmware({ type: 'E92', image: d.image, kernelMetadata: { ...metadata, initializesRamEcc: true },
        fetchImpl: kernelFetch, storage: storage(), onBackup: d.onBackup,
        recoveryBackup: { type: 'E92', password: 'FEEDFACECAFEBEEF' },
        apiFactory: options => {
            rates.push(options.baudRate)
            if (options.baudRate === 100000) {
                assert.ok(closedFirst)
                return d.api
            }
            return {
                ready: Promise.resolve(),
                ecu: { ProbeKernel: async () => ({ running: false }) },
                LoadBookEKernel: async () => { throw Object.assign(new Error('No BAM echo'), { httpStatus: 502, stage: 'BAM SBL upload' }) },
                Close: async () => { closedFirst = true }
            }
        } })
    assert.deepEqual(rates, [200000, 100000])
    assert.ok(d.events.includes('map'))
})
test('mismatched or invalid recovery password never opens an ECU session', async () => {
    for (const recoveryBackup of [{ type: 'E92', password: 'FEEDFACECAFEBEEF' }, { type: 'E78', password: '0000FACECAFEBEEF' }]) {
        await assert.rejects(flashFirmware({ type: 'E78', image: new Uint8Array(PROFILES.E78.imageSize),
            kernelMetadata: metadata, fetchImpl: kernelFetch, recoveryBackup,
            apiFactory: () => { assert.fail('must reject before opening') } }))
    }
})


test('a detected kernel skips both stock and BAM uploads', async () => {
    const reports = []
    const api = { ecu: { ProbeKernel: async () => ({ running: true }) } }
    const report = message => reports.push(message)
    await loadKernel(api, { type: 'E78' }, new Uint8Array(), report)
    await loadKernel(api, { type: 'GPEC2A', bam: true, bamBookE: true }, new Uint8Array(), report)
    assert.deepEqual(reports, ['Programming kernel already running', 'Programming kernel already running'])
})

test('resident kernel ready after programming mode skips upload and execution', async () => {
    const d = device('E78')
    d.api.ecu.EnableProgrammingMode = async () => ({ kernelReady: true })
    d.api.ecu.WriteMemory = async () => assert.fail('must not upload')
    await loadKernel(d.api, d.profile, kernel, () => {})
    assert.ok(!d.events.includes('execute'))
})

test('probe after a programming-mode timeout detects a missed ready frame', async () => {
    const d = device('E78', { programmingTimeout: true })
    let probes = 0
    d.api.ecu.ProbeKernel = async () => ({ running: ++probes > 1 })
    d.api.ecu.WriteMemory = async () => assert.fail('must not upload')
    await loadKernel(d.api, d.profile, kernel, () => {}, async () => {})
    assert.equal(probes, 2)
    assert.ok(!d.events.includes('execute'))
})
