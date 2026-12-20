# ECU Flasher GUI

Browser application for reading and flashing ECU firmware using ECUService.

[Open the standalone GUI](https://fl0wl0w.github.io/ECU-Flasher-GUI/). GitHub Actions builds and publishes the site on every push to `main`.
Kernel downloads, image validation, shadow backups, block selection, and
verification are shared by the standalone and embedded builds.

## Standalone Web Serial

```sh
git clone --recurse-submodules https://github.com/FL0WL0W/ECU-Flasher-GUI.git
cd ECU-Flasher-GUI
npm ci
npm run build
npm test
npm run dev
```

The standalone build fetches ECUService and EmbeddedIOServices and builds
both with Emscripten (4.0.19 by default). Set `EMSDK` to an existing installed
SDK to reuse it. The generated modules are in `dist/wasm/`; the entire
`dist/` directory can be served by a static HTTPS server. Local development
uses localhost, which browsers treat as a secure context.

In a browser supporting Web Serial, select the serial baud rate, connect an
SLCAN adapter, and choose an ECU. The adapter is configured for 500 kbit/s CAN.
E38, E39/E39A, E67, E78 and E92/E92A stock firmware operations are available.
Shadow backups remain available. BAM bootpin recovery and GPEC2A require
adapter-specific CAN bitrates and confirmed frame transmission beyond standard
SLCAN, so those recovery operations are available through the WiCAN platform.

The firmware workflow calls the same ECU/UDS API in both builds. On the
standalone build, SLCAN and ISO-TP run in EmbeddedIOServices WebAssembly;
ECUService and UDS run in a separate Asyncify-enabled WebAssembly module.
A serial connection is explicitly selected before starting an ECU session.

## Embedding in another application

The webpack configuration exports an async factory. A host can supply a
third argument:

```js
const shared = require('./ECU-Flasher-GUI/webpack.config.cjs')

module.exports = (env, argv) => shared(env, argv, {
    entry: require('node:path').resolve(__dirname, 'src/platform.js'),
    outputRoot: __dirname,
    title: 'My ECU Flasher',
    brand: 'My device',
    brandMark: 'M',
    html: ''
})
```

The platform module exports `API`, `apiFactory(options)`,
`initExtension(document, isBusy)`, and `supportsRecovery`. The factory
returns a session implementing `ready`, `ecu`, `uds`, `FlashBlock`,
and `Close`. The shared HTTP implementation in `src/api.js` accepts a
`baseURL` option. The host supplies its API endpoint when constructing
sessions. Hosts with BAM capability also supply `LoadBookEKernel` and
enable `supportsRecovery`.

The explicit platform entry excludes the standalone Web Serial modules and
WASM build plugin. The host can add its own device settings markup and
functionality, and gzip assets are emitted under its output directory.

## Tests

`npm test` checks the shared HTTP API, firmware workflows and build
assets. `npm run test:serial` checks simulated SLCAN traffic through the
actual compiled WASM modules. Both require a completed production build.

## Sources

The shared GUI originated in
[WiCAN-ECU-Flasher](https://github.com/FL0WL0W/WiCAN-ECU-Flasher).
The WebAssembly build and communication bridge follow
[EFIGenieEditor](https://github.com/FL0WL0W/EFIGenieEditor) revision
`47b460aca6a758aca37ce7d4cc35234e6b14f8f7`. JavaScriptUI is included as a
Git submodule. Kernel binaries are downloaded from the KernelMPC561,
KernelMPC5566 and KernelMPC5674F project releases.
