import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { hash } from '../src/flash.js'

const ReleaseAssetPlugin = createRequire(import.meta.url)('../build/ReleaseAssetPlugin.cjs')

test('latest release download preserves layout and validates asset integrity', async t => {
    const bytes = Buffer.from([1, 2, 3, 4])
    const asset = { name: 'Kernel-E38.bin', size: bytes.length,
        digest: `sha256:${hash(bytes)}`, browser_download_url: 'https://example.test/kernel.bin' }
    const release = { tag_name: 'Version1.0', html_url: 'https://example.test/release', assets: [asset] }
    const requests = []
    t.mock.method(globalThis, 'fetch', async url => {
        requests.push(url)
        return new Response(url === asset.browser_download_url ? bytes : JSON.stringify(release))
    })
    const options = { assetName: asset.name, maxSize: 4, metadata: {
        loadAddress: 0x240000, entryAddress: 0x240000, ramSize: 0x20000,
        sha256: 'must not override the downloaded checksum', size: 999
    } }
    const download = () => ReleaseAssetPlugin.download('https://github.com/FL0WL0W/BootloaderMPC', options)
    const plugin = await download()
    assert.deepEqual(requests, [
        'https://api.github.com/repos/FL0WL0W/BootloaderMPC/releases/latest', asset.browser_download_url
    ])
    assert.equal(plugin.metadata.version, release.tag_name)
    assert.equal(plugin.metadata.releaseURL, release.html_url)
    assert.equal(plugin.metadata.sha256, hash(bytes))
    assert.equal(plugin.metadata.size, 4)
    assert.equal(plugin.metadata.loadAddress, 0x240000)
    assert.equal(plugin.metadata.entryAddress, 0x240000)
    assert.equal(plugin.metadata.ramSize, 0x20000)
    options.maxSize = 3
    await assert.rejects(download, /maximum size/)
    options.maxSize = 4
    asset.size = 3
    await assert.rejects(download, /Invalid downloaded size/)
    asset.size = 4
    asset.digest = 'sha256:incorrect'
    await assert.rejects(download, /checksum/)
    asset.digest = undefined
    asset.name = 'wrong.bin'
    await assert.rejects(download, /missing from release/)
})
