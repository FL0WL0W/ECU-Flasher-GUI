import { sha256 } from '@noble/hashes/sha2.js'
import ECUFlasherAPI, { APIError, toHex } from './api.js'
import { PROFILES, validateImage } from './profiles.js'
import { normalizePassword } from './recovery.js'

// Pure JavaScript SHA-256 also works on the WiCAN's plain HTTP origin, where
// browsers do not expose crypto.subtle. Hashes match the kernels' ECC masking.
export const hash = bytes => toHex(sha256(bytes))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const hex = n => `0x${n.toString(16).toUpperCase().padStart(8, '0')}`
const isTimeout = error => error instanceof APIError && error.timeout

export function kernelWriteChunks(image, address) {
    const size = 2042, count = Math.floor(image.length / size)
    const offsets = image.length % size ? [count * size] : []
    for (let i = count - 1; i >= 0; --i) offsets.push(i * size)
    return offsets.map(offset => ({ address: address + offset, data: image.subarray(offset, offset + size) }))
}
export async function loadKernel(api, profile, kernel, report, wait = sleep) {
    if ((await api.ecu.ProbeKernel()).running) {
        report('Programming kernel already running', 0.12)
        return
    }
    if (profile.bamBookE) {
        report(`Loading ${profile.type} recovery kernel at ${profile.bamBaudRate / 1000} kbit/s`, 0.04)
        await api.LoadBookEKernel(kernel)
        return
    }
    if (!profile.bam) {
        report('Unlocking ECU', 0.02)
        await api.ecu.UnlockECU()
        report('Suppressing broadcast messages', 0.025)
        try { await api.ecu.SuppressBroadcastMessages({ suppress: true }) }
        catch (error) {
            // The custom application may omit the acknowledgment; stock ECUs need
            // the command before A5 01 or reject it with conditions-not-correct.
            if (!isTimeout(error)) throw error
        }
        // Some firmware resets into its bootloader without transmitting the 0x50
        // response. This bench-tested timeout is provisional until a RAM write ACKs.
        report('Entering programming mode', 0.03)
        try {
            if ((await api.ecu.EnableProgrammingMode())?.kernelReady) {
                report('Resident programming kernel ready', 0.12)
                return
            }
        } catch (error) {
            if (error instanceof APIError && error.requestService === 0x10 && error.negativeResponseCode === 0x22) {
                report('Continuing kernel load after programming-session NRC 0x22', 0.03)
            } else if (isTimeout(error)) {
                report('Waiting for bootloader after ECU reset', 0.03)
                await wait(1000)
            } else {
                // A resident kernel may reject the stock A5 command if its ready frame was missed.
                if (error instanceof APIError && (error.requestService === 0xA5 || error.transportError) &&
                    (await api.ecu.ProbeKernel()).running) {
                    report('Resident programming kernel ready', 0.12)
                    return
                }
                throw error
            }
        }
        if ((await api.ecu.ProbeKernel()).running) {
            report('Resident programming kernel ready', 0.12)
            return
        }
    }
    // BAM starts its handshake inside the first WriteMemory call, after the
    // complete first chunk has reached WiCAN. Avoid HTTP gaps before data.
    const chunks = profile.bam ? Array.from({ length: Math.ceil(kernel.length / 4000) }, (_, i) => ({
        address: profile.kernelAddress + i * 4000, data: kernel.subarray(i * 4000, (i + 1) * 4000)
    })) : kernelWriteChunks(kernel, profile.kernelAddress)
    for (let i = 0; i < chunks.length; ++i) {
        const { address, data } = chunks[i]
        report(`Loading kernel ${i + 1}/${chunks.length}`, 0.04 + 0.07 * i / chunks.length)
        try { await api.ecu.WriteMemory({ address, data }) }
        catch (error) { error.message = `Kernel load at ${hex(address)} (${data.length} bytes): ${error.message}`; throw error }
    }
    report('Starting kernel', 0.12)
    // Success requires the kernel's 0x99 ready. BAM waits during the final
    // write because its ROM starts execution automatically.
    await api.ecu.ExecuteMemory({ address: profile.kernelAddress })
}

export async function backupShadow(api, profile, { storage, onBackup = () => {}, now = () => new Date() } = {}) {
    const { address, length, passwordOffset } = profile.shadow
    const shadow = await uploadMemory(api, address, length, { label: 'shadow block' })
    const passwordBytes = shadow.subarray(passwordOffset, passwordOffset + 8)
    if (passwordBytes.length !== 8) throw new Error('Incomplete shadow password; flashing stopped')
    const backup = { type: profile.type, address, length, passwordAddress: address + passwordOffset,
        password: toHex(passwordBytes).toUpperCase(), shadow: toHex(shadow), savedAt: now().toISOString() }
    // Reveal the recovery value even if persistence fails, but never erase until
    // a durable backup can be written and read back successfully.
    onBackup(backup)
    if (!storage) throw new Error('Browser storage unavailable; shadow backup could not be saved')
    const key = 'WiCAN.ShadowBackups'
    try {
        const backups = JSON.parse(storage.getItem(key) || '[]')
        if (!Array.isArray(backups)) throw new Error('Invalid saved backup data')
        if (!backups.some(b => b.type === backup.type && b.shadow === backup.shadow)) backups.push(backup)
        const encoded = JSON.stringify(backups)
        storage.setItem(key, encoded)
        if (storage.getItem(key) !== encoded) throw new Error('Backup read-back failed')
        // Match EFIGenieEditor's existing password library as well.
        const passwords = JSON.parse(storage.getItem('ShadowPasswords') || '[]')
        if (!Array.isArray(passwords)) throw new Error('Invalid password library')
        if (!passwords.some(p => String(p).replace(/^0x/i, '').toUpperCase() === backup.password)) passwords.push(backup.password)
        storage.setItem('ShadowPasswords', JSON.stringify(passwords))
    } catch (cause) { throw new Error(`Shadow backup could not be saved; flashing stopped: ${cause.message}`) }
    return backup
}

export function validateBlockMap(blocks, profile, requireHash = true) {
    if (!Array.isArray(blocks) || !blocks.length) throw new Error('Empty flash block map')
    const sorted = [...blocks].sort((a, b) => a.address - b.address)
    let end = 0
    const ids = new Set()
    for (const b of sorted) {
        if (!Number.isInteger(b.id) || b.id < 0 || b.id > 255 || ids.has(b.id) || !Number.isInteger(b.address) ||
            !Number.isInteger(b.length) || b.address !== end || b.length <= 0 || b.length % 8 ||
            b.address + b.length > profile.imageSize || (requireHash && !/^[0-9a-f]{64}$/i.test(b.sha256 ?? '')))
            throw new Error('Flash block map does not match the selected ECU image')
        ids.add(b.id); end += b.length
    }
    if (end !== profile.imageSize) throw new Error('Flash block map does not cover the complete firmware image')
    return sorted
}
export function planFlash(image, blocks, profile) {
    return validateBlockMap(blocks, profile).map(block => {
        const data = image.slice(block.address, block.address + block.length)
        const sha = hash(data)
        return { block, data, sha256: sha, changed: sha !== block.sha256.toLowerCase() }
    })
}

function verificationHash(data, block, profile) {
    let bytes = data
    for (const [address, length] of profile.eccHoles) {
        const start = Math.max(address, block.address)
        const end = Math.min(address + length, block.address + block.length)
        if (end <= start) continue
        if (bytes === data) bytes = data.slice()
        bytes.fill(0xFF, start - block.address, end - block.address)
    }
    return hash(bytes)
}

async function openKernelSession(profile, { kernelMetadata, fetchImpl, apiFactory, baseURL,
    recoveryBackup, recoveryPassword, report, wait }) {
    let kernel = await fetchKernel(profile, kernelMetadata, fetchImpl, baseURL)
    let recoveryOptions = {}, loadProfile = profile
    if (recoveryBackup && (!profile.bamRamSize || profile.recoveryOnly || recoveryBackup.type !== profile.type))
        throw new Error('Recovery backup must match the selected ECU')
    const password = recoveryBackup?.password ?? (profile.recoveryOnly ? recoveryPassword : undefined)
    if (profile.recoveryOnly || recoveryBackup) {
        const shadowPassword = normalizePassword(password)
        const direct = kernelMetadata.initializesRamEcc === true
        if (profile.bookERecovery) {
            if (!direct) throw new Error(`${profile.type} recovery requires a RAM ECC-initializing kernel`)
            loadProfile = { ...profile, bam: true, bamBookE: true }
            recoveryOptions = { mode: 'bam', shadowPassword, bamBookE: true, ...(profile.recoveryOnly ? { bamAutobaud: true } : {}) }
        } else {
            kernel = bamPayload(profile, kernel, { initializesRamEcc: direct })
            const kernelAddress = direct ? profile.kernelAddress : 0x40000000
            loadProfile = { ...profile, bam: true, kernelAddress }
            recoveryOptions = { mode: 'bam', shadowPassword, kernelAddress, kernelSize: kernel.length }
        }
    }
    const open = baudRate => apiFactory({ ...recoveryOptions, baseURL, type: profile.type, baudRate, txId: 0x7E0, rxId: 0x7E8, fetchImpl })
    let baudRate = loadProfile.bam ? profile.bamBaudRate : 500000
    let api = open(baudRate)
    try {
        for (let attempt = 0; ; ++attempt) {
            await api.ready
            try {
                await loadKernel(api, loadProfile.bamBookE ? { ...loadProfile, bamBaudRate: baudRate } : loadProfile, kernel, report, wait)
                break
            } catch (error) {
                const reset = error.restartUpload === true
                const bamFailed = error.httpStatus === 502 && error.stage === 'BAM SBL upload'
                const useE92Fallback = (bamFailed || error.recoveryBaudFallback === true) && profile.type === 'E92'
                const streamInterrupted = error.httpStatus === 502 && error.frames > error.sblEchoedFrames
                const fixedRate = profile.type === 'E39' || profile.type === 'E78'
                const retryFixedRate = fixedRate && (bamFailed || streamInterrupted)
                if (!loadProfile.bamBookE || attempt >= 4 || (!reset && !useE92Fallback && !retryFixedRate)) throw error
                await api.Close()
                if (useE92Fallback) baudRate = 100000
                if (fixedRate)
                    report(`Retrying ${profile.label ?? profile.type} BAM at ${baudRate / 1000} kbit/s (attempt ${attempt + 2} of 5)`, 0.04)
                api = open(baudRate)
            }
        }
        return api
    } catch (error) {
        try { await api.Close() } catch { /* Preserve the loader error. */ }
        throw error
    }
}

/** Full image flash. No UDS operations occur before ECU ExecuteMemory succeeds. */
export async function flashFirmware({ type, image, kernelMetadata, fetchImpl = globalThis.fetch,
    apiFactory = options => new ECUFlasherAPI(options), baseURL = '', storage = globalThis.localStorage,
    onProgress = () => {}, onBackup = () => {}, wait = sleep, forceWriteEntire = false, recoveryBackup, recoveryPassword }) {
    const profile = validateImage(type, image)
    onProgress({ message: 'Checking bundled kernel', progress: 0 })
    const report = (message, progress) => onProgress({ message, progress })
    const api = await openKernelSession(profile, { kernelMetadata, fetchImpl, apiFactory, baseURL,
        recoveryBackup, recoveryPassword, report, wait })
    let failure
    try {
        let backup
        if (profile.shadow) {
            report('Reading and saving shadow block', 0.14)
            backup = await backupShadow(api, profile, { storage, onBackup })
        }
        const force = forceWriteEntire === true
        report(force ? 'Loading flash layout' : 'Reading flash block hashes', 0.17)
        const plan = force
            ? validateBlockMap((await api.uds.GetFlashLayout()).blocks, profile, false)
                .map(block => ({ block, data: image.subarray(block.address, block.address + block.length), changed: true }))
            : planFlash(image, (await api.uds.GetFlashBlockMap()).blocks, profile)
        // Keep the bootloader/entry blocks until last for full-image programming.
        const writes = plan.filter(b => b.changed)
            .sort((a, b) => b.block.address - a.block.address)
        for (let i = 0; i < writes.length; ++i) {
            const { block, data } = writes[i]
            report(`Streaming block ${block.id} at ${hex(block.address)} · ${data.length.toLocaleString()} bytes`,
                0.2 + 0.7 * i / writes.length)
            // One binary body eliminates per-chunk browser/HTTP round trips.
            // The device queues erase, opens download on its queue ACK, and
            // sends successive chunks while prior writes run on the ECU.
            const result = await api.FlashBlock({ blockId: block.id, address: block.address, data })
            if (result.bytes !== data.length) throw new Error(`Incomplete flash block ${block.id}`)
            report(`Block ${block.id} complete · ${result.transfers} transfers · ${Math.round(result.durationMs)} ms`,
                0.2 + 0.7 * (i + 1) / writes.length)
        }
        if (force) {
            report('Flash complete. Hash verification skipped. Power-cycle the ECU to start the firmware.', 1)
        } else {
            report('Verifying firmware hashes', 0.92)
            const verified = validateBlockMap((await api.uds.GetFlashBlockMap()).blocks, profile)
            for (const expected of plan) {
                const actual = verified.find(b => b.id === expected.block.id)
                if (!actual || actual.address !== expected.block.address || actual.length !== expected.block.length || actual.sha256.toLowerCase() !== verificationHash(expected.data, expected.block, profile))
                    throw new Error(`Verification failed for block ${expected.block.id}`)
            }
            report(writes.length ? 'Flash verified. Power-cycle the ECU to start the firmware.' : 'Firmware already matches. Power-cycle the ECU to start it.', 1)
        }
        return { writtenBlocks: writes.length, skippedBlocks: plan.length - writes.length, backup }
    } catch (error) { failure = error; throw error }
    finally {
        try { await api.Close() }
        catch (error) {
            if (!failure) report(`Flash complete, but session cleanup failed: ${error.message}`, 1)
        }
    }
}

// Updated kernels initialize BSS/heap/stack ECC themselves. Legacy releases
// retain the padded-RAM path until their manifest advertises that capability.
export function bamPayload(profile, kernel, { initializesRamEcc = false } = {}) {
    if (!profile.bamRamSize || !kernel.length || kernel.length > profile.kernelMaxSize) throw new Error('Invalid BAM kernel')
    if (initializesRamEcc) {
        const payload = new Uint8Array(Math.ceil(kernel.length / 8) * 8)
        payload.set(kernel)
        return payload
    }
    const payload = new Uint8Array(profile.bamRamSize - (profile.bamTailSize ?? 0))
    const words = new DataView(payload.buffer)
    for (const [i, word] of [0x3D800000 | (profile.kernelAddress >>> 16),
        0x618C0000 | (profile.kernelAddress & 0xFFFF), 0x7D8903A6, 0x4E800420].entries()) words.setUint32(i * 4, word, false)
    payload.set(kernel, profile.kernelAddress - 0x40000000)
    return payload
}

async function fetchKernel(profile, kernelMetadata, fetchImpl, baseURL) {
    if (profile.kernelRamSize && (kernelMetadata.loadAddress !== profile.kernelAddress ||
        kernelMetadata.entryAddress !== profile.kernelAddress || kernelMetadata.ramSize !== profile.kernelRamSize))
        throw new Error('Bundled kernel memory layout does not match the selected ECU')
    const response = await fetchImpl(`${baseURL}/${kernelMetadata.path}`, { cache: 'no-store' })
    if (!response.ok) throw new Error(`Unable to load bundled kernel: HTTP ${response.status}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const kernel = kernelMetadata.offset === undefined ? bytes
        : bytes.subarray(kernelMetadata.offset, kernelMetadata.offset + kernelMetadata.size)
    if (!kernel.length || kernel.length > profile.kernelMaxSize || kernel.length !== kernelMetadata.size || hash(kernel) !== kernelMetadata.sha256)
        throw new Error('Bundled kernel size or SHA-256 check failed')
    return kernel
}

/** Read exactly the requested range. Reject truncated, duplicated, or oversized
 * responses; never return a partial image as a successful firmware download. */
export async function uploadMemory(api, address, length, { label = 'firmware', onChunk = () => {} } = {}) {
    const image = new Uint8Array(length)
    let offset = 0, sequence = 1
    await api.uds.RequestUpload({ address, size: length, dataFormatIdentifier: 0 })
    try {
        while (offset < length) {
            const { payload } = await api.uds.TransferData({ blockSequenceCounter: sequence })
            if (!(payload instanceof Uint8Array) || payload.length < 2 || payload[0] !== sequence || payload.length - 1 > length - offset)
                throw new Error(`Incomplete or invalid ${label} response at ${hex(address + offset)}`)
            image.set(payload.subarray(1), offset)
            offset += payload.length - 1
            sequence = (sequence + 1) & 255
            onChunk(offset, length)
        }
        await api.uds.RequestTransferExit()
    } catch (error) {
        await api.uds.RequestTransferExit().catch(() => {})
        throw error
    }
    return image
}

/** Read the profile firmware range after loading the RAM kernel. No flash
 * erase or download/programming requests are issued. */
export async function readFirmware({ type, kernelMetadata, fetchImpl = globalThis.fetch,
    apiFactory = options => new ECUFlasherAPI(options), baseURL = '',
    onProgress = () => {}, wait = sleep, recoveryBackup, recoveryPassword }) {
    const profile = PROFILES[type]
    if (!profile) throw new Error('Select a supported ECU type')
    const report = (message, progress) => onProgress({ message, progress })
    const memory = 'firmware'
    report('Checking bundled kernel', 0)
    const api = await openKernelSession(profile, { kernelMetadata, fetchImpl, apiFactory, baseURL,
        recoveryBackup, recoveryPassword, report, wait })
    let failure
    try {
        report(`Reading ${type} ${memory}`, 0.14)
        const image = await uploadMemory(api, profile.readAddress ?? 0, profile.imageSize, {
            label: memory,
            onChunk(bytes, total) {
                report(`Reading ${type} ${memory} · ${bytes.toLocaleString()} / ${total.toLocaleString()} bytes`,
                    0.14 + 0.8 * bytes / total)
            }
        })
        report(`${memory} read complete. Downloading binary. Power-cycle the ECU to start the firmware.`, 1)
        return { type, image, memory: memory.toLowerCase(), savedAt: new Date().toISOString() }
    } catch (error) { failure = error; throw error }
    finally {
        try { await api.Close() }
        catch (error) {
            if (!failure) report(`${memory} read complete, but session cleanup failed: ${error.message}`, 1)
        }
    }
}
