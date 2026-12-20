const { createHash } = require('node:crypto')

// Resolve once per webpack invocation, including webpack-dev-server/watch.
module.exports = class ReleaseAssetPlugin {
    static async download(url, { assetName, define, maxSize = Infinity, metadata = {} }) {
        const endpoint = new URL(url)
        if(endpoint.hostname === 'github.com') {
            const [owner, repository] = endpoint.pathname.split('/').filter(Boolean)
            endpoint.href = `https://api.github.com/repos/${owner}/${repository.replace(/\.git$/, '')}/releases/latest`
        }
        const get = async url => {
            const headers = { 'User-Agent': 'ReleaseAssetPlugin', Accept: 'application/vnd.github+json' }
            if (url === endpoint.href && endpoint.origin === 'https://api.github.com' && process.env.GITHUB_TOKEN)
                headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
            const response = await fetch(url, {
                headers,
                signal: AbortSignal.timeout(60000)
            })
            if(!response.ok) throw new Error(`Release asset download failed: ${response.status} ${url}`)
            return response
        }
        const release = await (await get(endpoint.href)).json()
        const asset = release.assets?.find(asset => asset.name === assetName)
        if(!asset) throw new Error(`${assetName} is missing from release ${release.tag_name}`)
        const bytes = Buffer.from(await (await get(asset.browser_download_url)).arrayBuffer())
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        if(!bytes.length || bytes.length !== asset.size)
            throw new Error(`Invalid downloaded size for ${assetName}`)
        if(bytes.length > maxSize)
            throw new Error(`${assetName} exceeds the maximum size of ${maxSize} bytes`)
        if(asset.digest && asset.digest !== `sha256:${sha256}`)
            throw new Error(`Release checksum does not match ${assetName}`)
        return { bytes, assetName, define, metadata: {
            ...metadata, version: release.tag_name, releaseURL: release.html_url, sha256, size: bytes.length
        } }
    }

    static fromFile(file, { assetName, define, maxSize, metadata }) {
        const bytes = require('node:fs').readFileSync(file)
        if (!bytes.length || bytes.length > maxSize) throw new Error(`Invalid kernel size for ${file}`)
        return { bytes, assetName, define, metadata: {
            ...metadata, version: 'Local build', size: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex')
        } }
    }

    constructor(kernels) {
        this.kernels = kernels
    }

    apply(compiler) {
        const path = 'kernels/bundle.bin'
        const manifest = {}
        let offset = 0
        for (const { assetName, bytes, metadata } of this.kernels) {
            manifest[assetName] = { ...metadata, offset }
            offset += bytes.length
        }

        // A newline-terminated JSON index precedes the concatenated binaries.
        // Index offsets are relative to the first byte after the newline.
        const index = Buffer.from(JSON.stringify(manifest) + '\n')
        const definitions = Object.fromEntries(this.kernels.map(({ assetName, define }) => [
            define, JSON.stringify({ ...manifest[assetName], path, offset: index.length + manifest[assetName].offset })
        ]))
        new compiler.webpack.DefinePlugin(definitions).apply(compiler)
        compiler.hooks.thisCompilation.tap('ReleaseAssetPlugin', compilation => {
            compilation.hooks.processAssets.tap({
                name: 'ReleaseAssetPlugin', stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL
            }, () => {
                const { RawSource } = compiler.webpack.sources
                compilation.emitAsset(path, new RawSource(Buffer.concat([index, ...this.kernels.map(kernel => kernel.bytes)])))
            })
        })
    }
}
