const path = require('node:path')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const webpack = require('webpack')
const HtmlWebpackPlugin = require('html-webpack-plugin')
const MiniCssExtractPlugin = require('mini-css-extract-plugin')
const CompressionPlugin = require('compression-webpack-plugin')
const TerserPlugin = require('terser-webpack-plugin')
const zopfli = require('@gfx/zopfli')
const ReleaseAssetPlugin = require('./build/ReleaseAssetPlugin.cjs')

module.exports = async (env, argv, platform = {}) => {
    const outputRoot = platform.outputRoot || __dirname
    const wasm = platform.entry ? [] : [await require('./build/WebAssemblyPlugin.cjs').prepare(__dirname)]
    const mpc561Repo = 'https://github.com/FL0WL0W/KernelMPC561'
    const mpc5674fRepo = 'https://github.com/FL0WL0W/KernelMPC5674F'
    const mpc5566Repo = 'https://github.com/FL0WL0W/KernelMPC5566'
    const loadKernel = (pathVariable, repo, options) => {
        const file = process.env[pathVariable]
        return file ? ReleaseAssetPlugin.fromFile(file, options) : ReleaseAssetPlugin.download(repo, options)
    }
    // Keep the two MPC5674F variants adjacent, followed by the MPC5566 image.
    const kernels = await Promise.all([
        loadKernel('GPEC2A_KERNEL_PATH', mpc5674fRepo, {
            assetName: 'Kernel-GPEC2A.bin', define: 'GPEC2A_KERNEL', maxSize: 0x10000,
            metadata: { loadAddress: 0x40010000, entryAddress: 0x40010000, initializesRamEcc: true }
        }),
        loadKernel('E92_KERNEL_PATH', mpc5674fRepo, {
            assetName: 'Kernel-E92.bin', define: 'E92_KERNEL', maxSize: 0x20000,
            metadata: { loadAddress: 0x40010000, entryAddress: 0x40010000, initializesRamEcc: true }
        }),
        loadKernel('E78_KERNEL_PATH', mpc5566Repo, {
            assetName: 'Kernel-E78.bin', define: 'E78_KERNEL', maxSize: 0xC000,
            metadata: { loadAddress: 0x40014000, entryAddress: 0x40014000, initializesRamEcc: true }
        }),
        loadKernel('E38_KERNEL_PATH', mpc561Repo, {
            assetName: 'Kernel-E38.bin', define: 'MPC561_KERNEL', maxSize: 0x20000,
            metadata: { loadAddress: 0x240000, entryAddress: 0x240000, ramSize: 0x20000, readOnly: false }
        }),
        loadKernel('E67_KERNEL_PATH', mpc561Repo, {
            assetName: 'Kernel-E67.bin', define: 'E67_KERNEL', maxSize: 0x20000,
            metadata: { loadAddress: 0x240000, entryAddress: 0x240000, ramSize: 0x20000, readOnly: false }
        }),
        loadKernel('E39_KERNEL_PATH', mpc5566Repo, {
            assetName: 'Kernel-E39.bin', define: 'E39_KERNEL', maxSize: 0x10000,
            metadata: { loadAddress: 0x40008000, entryAddress: 0x40008000, initializesRamEcc: true }
        })
    ])
    return {
        entry: path.resolve(__dirname, 'src/index.js'),
        output: { path: path.resolve(outputRoot, 'dist'), filename: 'app.js', clean: true },
        devtool: false,
        resolve: { alias: { '@flasher-platform': platform.entry || path.resolve(__dirname, 'src/serial-platform.js') }, modules: [path.resolve(__dirname, 'node_modules'), 'node_modules'] },
        optimization: {
            minimize: argv.mode === 'production',
            minimizer: [new TerserPlugin({ extractComments: false, terserOptions: { keep_classnames: true } })]
        },
        module: { rules: [
            { test: /vendor[\\/]JavascriptUI[\\/].*\.js$/, resolve: { fullySpecified: false } },
            { test: /\.css$/, use: [MiniCssExtractPlugin.loader, 'css-loader'] }
        ] },
        plugins: [
            ...wasm,
            ...wasm.map(plugin => new webpack.DefinePlugin({
                WASM_ASSET_VERSION: webpack.DefinePlugin.runtimeValue(() => {
                    const hash = createHash('sha256')
                    for (const name of ['embedded-io.mjs', 'embedded-io.wasm', 'ecu-service.mjs', 'ecu-service.wasm'])
                        hash.update(fs.readFileSync(path.join(plugin.output, name)))
                    return JSON.stringify(hash.digest('hex').slice(0, 16))
                }, true)
            })),
            new ReleaseAssetPlugin(kernels),
            new MiniCssExtractPlugin({ filename: 'app.css' }),
            new HtmlWebpackPlugin({ hash: !platform.entry, template: path.resolve(__dirname, 'src/index.html'), title: platform.title || 'ECU Flasher', brand: platform.brand || 'ECU', brandMark: platform.brandMark || 'E', extensionHtml: platform.html || '' }),
            ...(argv.mode === 'production' ? [
                { apply(compiler) {
                    compiler.hooks.beforeRun.tap('CleanGzipOutput', () => fs.rmSync(path.resolve(outputRoot, 'distGZ'), { recursive: true, force: true }))
                } },
                new CompressionPlugin({
                    filename: '../distGZ/[path][base].gz',
                    algorithm(input, options, callback) { return zopfli.gzip(input, options, callback) },
                    compressionOptions: { numiterations: 15 },
                    test: /./, threshold: 0, minRatio: Infinity
                })
            ] : [])
        ],
        devServer: {
            port: 3000, host: '127.0.0.1', hot: true, compress: true,
            ...(platform.proxy ? { proxy: platform.proxy } : {})
        }
    }
}
