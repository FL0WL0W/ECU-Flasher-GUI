import test from 'node:test'
import assert from 'node:assert/strict'
import { addRecoveryBackup, recoveryBackups, normalizePassword } from '../src/recovery.js'
import { bamPayload, loadKernel } from '../src/flash.js'
import { PROFILES } from '../src/profiles.js'

const storage = () => { const values = new Map(); return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) } }
test('password backups validate, persist, deduplicate and filter by ECU type', () => {
    const store = storage()
    const backup = addRecoveryBackup(store, 'E78', '0xfeedfacecafebeef')
    assert.equal(backup.password, 'FEEDFACECAFEBEEF')
    assert.equal(backup.passwordOnly, true)
    addRecoveryBackup(store, 'E78', backup.password)
    addRecoveryBackup(store, 'E92', backup.password)
    assert.equal(recoveryBackups(store, 'E78').length, 1)
    assert.equal(recoveryBackups(store, 'E92')[0].type, 'E92')
    assert.equal(recoveryBackups(store, 'E38').length, 0)
    for (const bad of ['', '1234', '0000FACECAFEBEEF', 'FEEDFFFFCAFEBEEF', 'FEEDFACECAFEBEEZ'])
        assert.throws(() => normalizePassword(bad))
    assert.throws(() => addRecoveryBackup(store, 'E38', backup.password))
})
for (const type of ['E78', 'E92']) test(`${type}: BAM streams the kernel directly at its linked entry`, async () => {
    const profile = PROFILES[type], kernel = Uint8Array.of(0x60, 0, 0, 0, 0x4e, 0x80, 0, 0x20, 0x55)
    const payload = bamPayload(profile, kernel, { initializesRamEcc: true })
    assert.equal(payload.length, 16)
    assert.deepEqual(payload.subarray(0, kernel.length), kernel)
    assert.deepEqual(payload.subarray(kernel.length), new Uint8Array(7))
    let offset = 0, executed = false
    const api = { ecu: {
        ProbeKernel: async () => ({ running: false }),
        UnlockECU: async () => {}, SuppressBroadcastMessages: async () => {}, EnableProgrammingMode: async () => {},
        WriteMemory: async ({ address, data }) => {
            assert.equal(address, profile.kernelAddress + offset)
            assert.deepEqual(data, payload.subarray(offset, offset + data.length))
            offset += data.length
        },
        ExecuteMemory: async ({ address }) => { assert.equal(address, profile.kernelAddress); assert.equal(offset, payload.length); executed = true }
    } }
    await loadKernel(api, { ...profile, bam: true }, payload, () => {})
    assert.equal(executed, true)
})

test('legacy kernels retain RAM initialization until capability is advertised', () => {
    const profile = PROFILES.E78, kernel = Uint8Array.of(0x60,0,0,0)
    const payload = bamPayload(profile, kernel)
    assert.equal(payload.length, profile.bamRamSize)
    assert.deepEqual(payload.subarray(profile.kernelAddress - 0x40000000, profile.kernelAddress - 0x40000000 + 4), kernel)
    assert.equal(new DataView(payload.buffer).getUint32(12), 0x4E800420)
})
