import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { hash } from '../src/flash.js'

test('every webpack asset has an identical gzip counterpart', () => {
    const assets = ['index.html', 'app.js', 'app.css', 'kernels/bundle.bin']
    assert.deepEqual(fs.readdirSync('distGZ/kernels'), ['bundle.bin.gz'])
    let total = 0
    for (const asset of assets) {
        const plain = fs.readFileSync(`dist/${asset}`)
        const packed = fs.readFileSync(`distGZ/${asset}.gz`)
        assert.deepEqual(gunzipSync(packed), plain)
        total += packed.length
    }
    assert.ok(total < 0x180000)
})

test('kernel bundle index matches its binaries, memory layouts, and provenance', () => {
    const bundle = fs.readFileSync('dist/kernels/bundle.bin')
    const payloadStart = bundle.indexOf(10) + 1
    assert.ok(payloadStart > 0)
    const manifest = JSON.parse(bundle.subarray(0, payloadStart))
    let nextOffset = 0
    const layouts = [
        ['GPEC2A', 'BootloaderMPC', 0x40010000, 0x10000],
        ['E92', 'BootloaderMPC', 0x40010000, 0x20000],
        ['E78', 'BootloaderMPC', 0x40014000, 0xC000],
        ['E38', 'BootloaderMPC', 0x240000, 0x20000],
        ['E67', 'BootloaderMPC', 0x240000, 0x20000],
        ['E39', 'BootloaderMPC', 0x40008000, 0x10000]
    ]
    for (const [type, repository, address, maxSize] of layouts) {
        const metadata = manifest[`Kernel-${type === 'E39' ? 'E39A' : type}.bin`]
        assert.equal(metadata.offset, nextOffset)
        const start = payloadStart + metadata.offset
        const bytes = bundle.subarray(start, start + metadata.size)
        assert.equal(bytes.length, metadata.size)
        assert.equal(hash(bytes), metadata.sha256)
        const localPath = process.env[`${type}_KERNEL_PATH`]
        if (localPath) {
            assert.equal(metadata.version, 'Local build')
            assert.deepEqual(bytes, fs.readFileSync(localPath))
        } else if (metadata.version !== 'Local build') {
            assert.ok(metadata.releaseURL === (`https://github.com/FL0WL0W/${repository}/releases/tag/${metadata.version}`))
        }
        assert.ok(metadata.version)
        assert.equal(metadata.loadAddress, address)
        assert.equal(metadata.entryAddress, address)
        assert.ok(metadata.size > 0 && metadata.size <= maxSize)
        if (type === 'E38' || type === 'E67') {
            assert.equal(metadata.ramSize, 128 * 1024)
            assert.equal(metadata.readOnly, false)
        }
        nextOffset += bytes.length
    }
    assert.equal(Object.keys(manifest).length, layouts.length)
    assert.equal(payloadStart + nextOffset, bundle.length)
})
