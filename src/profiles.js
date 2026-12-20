const mpc5674f = {
    bamRamSize: 0x40000, bamTailSize: 16, bamBaudRate: 200000, bookERecovery: true,
    imageSize: 0x400000, kernelAddress: 0x40010000, kernelMaxSize: 0x20000,
    // Flash A shadow, with the BAM password at 0x00FFFDD8.
    shadow: { address: 0x00FFC000, length: 0x4000, passwordOffset: 0x3DD8 },
    eccHoles: [[0x1FFF8, 8], [0x2FFF8, 8]]
}

const mpc561 = {
    imageSize: 0x200000, readAddress: 0x00000000, eccHoles: [],
    kernelAddress: 0x00240000, kernelMaxSize: 0x20000, kernelRamSize: 0x20000
}

const mpc5566 = {
    imageSize: 0x300000, kernelAddress: 0x40014000, kernelMaxSize: 0xC000, bookERecovery: true,
    shadow: { address: 0x00FFFC00, length: 0x400, passwordOffset: 0x1D8 },
    eccHoles: [[0x3FE0, 0x20], [0x1FFE0, 0x20]]
}

export const PROFILES = Object.freeze({
    E38: Object.freeze({ ...mpc561, type: 'E38' }),
    E67: Object.freeze({ ...mpc561, type: 'E67' }),
    E39: Object.freeze({ ...mpc5566, type: 'E39', label: 'E39/E39A', bamRamSize: 0x20000, bamBaudRate: 400000, kernelAddress: 0x40008000, kernelMaxSize: 0x10000, eccHoles: [[0x0400, 0x40]] }),
    E78: Object.freeze({ ...mpc5566, type: 'E78', bamRamSize: 0x20000, bamBaudRate: 200000 }),
    E92: Object.freeze({ ...mpc5674f, type: 'E92', label: 'E92/E92A' }),
    GPEC2A: Object.freeze({ ...mpc5674f, type: 'GPEC2A', recoveryOnly: true, shadow: undefined, kernelMaxSize: 0x10000, eccHoles: [] })
})
export function validateImage(type, bytes) {
    const profile = PROFILES[type]
    if (!profile) throw new Error('Select a supported ECU type')
    if (profile.readOnly) throw new Error(`${type} supports firmware reads only; flashing is not available`)
    if (bytes.byteLength !== profile.imageSize)
        throw new Error(`${type} requires a full ${profile.imageSize / 0x100000} MiB .bin image (${profile.imageSize.toLocaleString('en-US')} bytes)`)
    return profile
}
