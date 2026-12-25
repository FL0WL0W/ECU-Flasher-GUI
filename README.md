# ECU Flasher GUI

Browser application for reading and flashing ECU firmware using ECUService.

[Open the standalone GUI](https://fl0wl0w.github.io/ECU-Flasher-GUI/). GitHub Actions builds and publishes the site on every push to `main`.
Kernel downloads, image validation, shadow backups, block selection, and
verification are shared by the standalone and embedded builds.

## Standalone CAN adapters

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

In Chrome or Edge, select either SLCAN (Web Serial) or CANable / candleLight
(WebUSB), connect the adapter, and choose an ECU. The SLCAN serial baud rate
is configurable. Both transports configure the CAN channel for 500 kbit/s.
E38, E39/E39A, E67, E78 and E92/E92A stock firmware operations are available.
Shadow backups remain available. Selecting CANable also enables BAM Book E
bootpin recovery for E39, E78, E92 and GPEC2A. Power-cycle the ECU with its boot
straps set before starting a recovery session. The browser uses ECUService to
verify each ROM/SBL echo at the recovery CAN rate, then switches to 500 kbit/s
and probes the programming kernel before starting firmware operations. The
adapter's USB transmit echo does not substitute for the ECU's echo. If the
adapter advertises one-shot transmission it is enabled for BAM. SLCAN
continues to support stock firmware operations.

CANable adapters must run gs_usb-compatible candleLight firmware. For
CANable 2.0, select the candleLight firmware from the
[CANable updater](https://canable.io/updater/canable2.html). Windows uses
WinUSB, which candleLight's USB compatibility descriptors normally install
automatically. On Linux, the kernel's gs_usb driver usually binds the adapter
to SocketCAN. Install the included rule to give local users access to USB and
unbind the gs_usb interface when it connects:

```sh
sudo install -m 0644 linux/60-ecu-flasher-canable.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
```

Unplug and reconnect the adapter. The rule applies to devices with USB ID
1d50:606f. Remove the rule and reconnect the device when you want to use
SocketCAN again. For snap Chromium, connect its raw-usb interface if needed
(`sudo snap connect chromium:raw-usb`). The GUI displays these instructions
on Linux when CANable is selected.

The firmware workflow calls the same ECU/UDS API in both builds. On the
standalone build, SLCAN, gs_usb CAN framing and ISO-TP run in WebAssembly;
ECUService and UDS run in a separate Asyncify-enabled WebAssembly module.
A USB or serial connection is explicitly selected before starting an ECU session.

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
assets. `npm run test:serial` checks simulated SLCAN and gs_usb traffic through the
actual compiled WASM modules. Both require a completed production build.

## Sources

The shared GUI originated in
[WiCAN-ECU-Flasher](https://github.com/FL0WL0W/WiCAN-ECU-Flasher).
The WebAssembly build and communication bridge follow
[EFIGenieEditor](https://github.com/FL0WL0W/EFIGenieEditor) revision
`47b460aca6a758aca37ce7d4cc35234e6b14f8f7`. JavaScriptUI is included as a
Git submodule. Kernel binaries come from [the latest BootloaderMPC release](https://github.com/FL0WL0W/BootloaderMPC/releases/latest).
