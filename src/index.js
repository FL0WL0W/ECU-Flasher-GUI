import { recoveryBackups, addRecoveryBackup } from './recovery.js'
import '@ungap/custom-elements'
import './ui-compat.js'
import UISelection from '../vendor/JavascriptUI/UISelection.js'
import UIButton from '../vendor/JavascriptUI/UIButton.js'
import '../vendor/JavascriptUI/UI.css'
import './styles.css'
import { apiFactory, initExtension, API, supportsRecovery } from '@flasher-platform'
import { PROFILES, validateImage } from './profiles.js'
import { flashFirmware, readFirmware } from './flash.js'

const kernels = { E38: MPC561_KERNEL, E39: E39_KERNEL, E67: E67_KERNEL, E78: E78_KERNEL, E92: E92_KERNEL, GPEC2A: GPEC2A_KERNEL }
const availableECUTypes = () => Object.keys(kernels).filter(type => kernels[type] && (supportsRecovery || !PROFILES[type].recoveryOnly))
let ecuTypes = availableECUTypes()
const el = id => document.getElementById(id)
const baseURL = new URL('.', document.baseURI).href.replace(/\/$/, '')
// Developer-console override, deliberately reset on every page load.
window.forceWriteEntire = false
let busy = false, backup = null
let selectedType = 'E78'
try {
    const savedType = localStorage.getItem('WiCAN.SelectedECU')
    if (ecuTypes.includes(savedType)) selectedType = savedType
} catch { /* ECU selection still works when browser storage is unavailable. */ }
const select = new UISelection({ options: ecuTypes.map(type => ({ name: PROFILES[type].label ?? type, value: type })), value: selectedType, selectHidden: true })
select.id = 'ecu-type'; select.setAttribute('role', 'combobox'); select.setAttribute('aria-labelledby', 'ecu-label')
select.setAttribute('aria-haspopup', 'listbox'); select.setAttribute('aria-expanded', 'false'); select.tabIndex = 0
select.contextMenu.setAttribute('role', 'listbox')
select.contextMenu.addEventListener('close', () => select.setAttribute('aria-expanded', 'false'))
select.selectedElement.addEventListener('click', () => { if (!busy) select.setAttribute('aria-expanded', 'true') })
select.addEventListener('keydown', event => {
    if (busy) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const direction = event.key === 'ArrowDown' ? 1 : -1
        select.value = ecuTypes[(ecuTypes.indexOf(select.value) + direction + ecuTypes.length) % ecuTypes.length]
    } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault(); select.contextMenu.show(); select.setAttribute('aria-expanded', 'true')
    } else if (event.key === 'Escape') select.contextMenu.hide()
})
el('ecu-control').append(select)
function button(label, parent, onClick, className = '') {
    const control = new UIButton({ label })
    control.classList.add('action', ...className.split(' ').filter(Boolean))
    control.setAttribute('role', 'button'); control.tabIndex = 0
    control.addEventListener('click', () => { if (control.getAttribute('aria-disabled') !== 'true') onClick() })
    control.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); control.click() }
    })
    el(parent).append(control)
    return control
}
const browse = button('Browse files', 'browse-control', () => el('firmware-file').click(), 'secondary')
const read = button('Read firmware', 'read-control', runRead, 'secondary')
const flash = button('Flash firmware', 'flash-control', run, 'primary')
const downloadBackup = button('Download backup', 'backup-control', () => {
    if (!backup) return
    download(JSON.stringify(backup, null, 2), `${backup.type}-shadow-${backup.savedAt.replace(/[:.]/g, '-')}.json`, 'application/json')
}, 'secondary')
const recoveryFlash = button('Flash firmware', 'recovery-flash-control', () => run(true), 'primary')
const recoveryRead = button('Read firmware', 'recovery-read-control', () => runRead({ recoveryBackup: backup }), 'secondary')
const directPassword = el('direct-recovery-password')
function directRecoveryOptions() {
    return { recoveryPassword: directPassword.value }
}
const directRead = button('Read firmware', 'direct-read-control', () => runRead(directRecoveryOptions()), 'secondary')
const directFlash = button('Flash firmware', 'direct-flash-control', () => run(false, directRecoveryOptions()), 'primary')
directPassword.addEventListener('change', update)
function disabled(button, value) { button.setAttribute('aria-disabled', String(value)); button.tabIndex = value ? -1 : 0 }
function update() {
    const type = select.value, profile = PROFILES[type], kernel = kernels[type], file = el('firmware-file').files[0]
    el('kernel-info').textContent = `Bundled kernel ${kernel.version} · ${kernel.size.toLocaleString()} bytes${profile.readOnly ? ` · ${profile.imageSize / 0x100000} MiB firmware read only` : ''}`
    el('firmware-field').hidden = Boolean(profile.readOnly)
    read.label = 'Read firmware'
    el('file-size').textContent = file ? `${file.size.toLocaleString()} bytes · .bin` : `Full ${profile.imageSize / 0x100000} MiB binary · .bin`
    el('file-name').textContent = file?.name || 'Choose a firmware image'
    let valid = false
    try {
        if (file && !profile.readOnly) {
            if (!/\.bin$/i.test(file.name)) throw new Error('Choose a .bin firmware image.')
            validateImage(type, { byteLength: file.size })
            valid = true
        }
        el('file-validation').textContent = profile.readOnly ? 'E38 firmware read only; flashing is not available.' : valid ? `${type} image ready · ${profile.imageSize / 0x100000} MiB full firmware` : `Select a full ${type} image${profile.recoveryOnly ? ' for BAM recovery.' : ' to flash, or read firmware from the ECU.'}`
        el('file-validation').classList.remove('error')
    } catch (error) { el('file-validation').textContent = error.message; el('file-validation').classList.add('error') }
    const bamRecovery = Boolean(supportsRecovery && profile.bamRamSize && !profile.recoveryOnly)
    recoveryFlash.hidden = recoveryRead.hidden = !bamRecovery
    disabled(recoveryFlash, busy || !bamRecovery || !valid || !backup || backup.type !== type);
    disabled(downloadBackup, busy || !backup);
    el('recovery-add').disabled = busy; el('recovery-password').disabled = busy;
    el('recovery-backups').disabled = busy;
    el('recovery-add-form').hidden = !bamRecovery
    el('bootpin-recovery').hidden = !bamRecovery
    const bookEHint = el('bam-booke-recovery');
    bookEHint.hidden = !bamRecovery || !profile.bookERecovery;
    bookEHint.textContent = profile.type === 'E39' || profile.type === 'E78'
        ? `Bootpin recovery loads the SBL and kernel at ${profile.bamBaudRate / 1000} kbit/s. The kernel then switches to 500 kbit/s.`
        : 'Book E recovery loads the SBL and kernel at fixed 200 kbit/s, with 100 kbit/s fallback. The kernel then switches to 500 kbit/s.';
    el('backup-panel').hidden = !profile.shadow || profile.recoveryOnly;
    el('backup-title').textContent = bamRecovery ? 'Recovery backups' : 'Shadow backups'
    el('direct-recovery-panel').hidden = !profile.recoveryOnly;
    const passwordSelected = Boolean(directPassword.value)
    directPassword.disabled = busy
    disabled(recoveryRead, busy || !bamRecovery || !backup || backup.type !== type)
    disabled(directRead, busy || !passwordSelected)
    disabled(directFlash, busy || !passwordSelected || !valid)
    flash.hidden = read.hidden = Boolean(profile.recoveryOnly);
    disabled(flash, busy || !valid || Boolean(profile.recoveryOnly)); disabled(read, busy || Boolean(profile.recoveryOnly)); disabled(browse, busy || Boolean(profile.readOnly))
    el('firmware-file').disabled = busy
    select.inert = busy; select.tabIndex = busy ? -1 : 0
    select.setAttribute('aria-disabled', String(busy))
    if (busy) select.contextMenu.hide()
}
select.addEventListener('change', () => {
    directPassword.value = ''
    try { localStorage.setItem('WiCAN.SelectedECU', select.value) } catch { /* Keep selection usable without persistence. */ }
    restoreBackups()
    update()
})
el('firmware-file').addEventListener('change', update)
window.addEventListener('beforeunload', event => { if (busy) { event.preventDefault(); event.returnValue = '' } })
function showBackup(value) {
    backup = value
    el('backup-description').textContent = value ? `${value.type} · ${value.shadow ? `${value.length.toLocaleString()} shadow bytes` : 'Password only'} · ${new Date(value.savedAt).toLocaleString()}` : 'No recovery backups for this ECU type.'
    el('shadow-password').textContent = value?.password || ''
    el('backup-state').textContent = value ? 'Saved' : 'Empty'
}
function restoreBackups(preferred) {
    const list = el('recovery-backups')
    list.replaceChildren()
    if (PROFILES[select.value].recoveryOnly) { showBackup(null); return }
    try {
        const saved = recoveryBackups(localStorage, select.value)
        for (const [i, value] of saved.entries()) {
            const option = document.createElement('option')
            option.value = String(i)
            option.textContent = `${value.type} · ${value.password} · ${new Date(value.savedAt).toLocaleString()}`
            list.append(option)
        }
        const preferredIndex = preferred ? saved.findIndex(b => b.password === preferred.password && b.savedAt === preferred.savedAt) : -1
        const index = preferredIndex < 0 ? saved.length - 1 : preferredIndex
        list.value = String(index)
        showBackup(saved[index] || null)
    } catch (error) { showBackup(null); el('recovery-error').textContent = error.message }
}
el('recovery-backups').addEventListener('change', () => {
    try { showBackup(recoveryBackups(localStorage, select.value)[Number(el('recovery-backups').value)]); update() }
    catch (error) { el('recovery-error').textContent = error.message }
})
el('recovery-add-form').addEventListener('submit', event => {
    event.preventDefault()
    if (busy) return
    try {
        const saved = addRecoveryBackup(localStorage, select.value, el('recovery-password').value)
        el('recovery-password').value = ''; el('recovery-error').textContent = ''
        restoreBackups(saved); update()
    } catch (error) { el('recovery-error').textContent = error.message }
})
restoreBackups()
function progress({ message, progress }) {
    el('progress').value = progress
    el('percent').textContent = `${Math.round(progress * 100)}%`
    el('status').textContent = message
    const stage = el('progress-panel').dataset.operation === 'read'
        ? progress < 0.14 ? 0 : progress === 0.14 ? 1 : progress < 1 ? 2 : 3
        : progress < 0.14 ? 0 : progress < 0.17 ? 1 : progress < 0.92 ? 2 : 3
    for (const [index, step] of [...el('steps').children].entries()) {
        step.classList.toggle('active', index === stage)
        step.classList.toggle('done', index < stage || progress === 1)
    }
}
function download(data, filename, type = 'application/octet-stream') {
    const url = URL.createObjectURL(new Blob([data], { type }))
    const a = document.createElement('a'); a.href = url; a.download = filename
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function setSteps(operation) {
    el('progress-panel').dataset.operation = operation
    el('progress-title').textContent = operation === 'read' ? 'Read progress' : 'Flash progress'
    const labels = operation === 'read'
        ? ['Load kernel', 'Begin read', 'Read firmware', 'Download binary']
        : ['Load kernel', PROFILES[select.value].shadow ? 'Save shadow block' : 'Read sector hashes', 'Flash changed blocks', 'Verify hashes']
    for (const [i, step] of [...el('steps').children].entries()) step.textContent = labels[i]
}
async function runRead(recoveryOptions = {}) {
    if (busy) return
    const type = select.value
    setSteps('read')
    busy = true; update(); el('progress-panel').hidden = false
    el('status').classList.remove('error'); el('phase').textContent = 'Reading'
    try {
        await adapterLifecycle?.beginOperation?.()
        const result = await readFirmware({ apiFactory, baseURL, type, kernelMetadata: kernels[type], onProgress: progress, ...recoveryOptions })
        download(result.image, `${type}-${result.memory}-${result.savedAt.replace(/[:.]/g, '-')}.bin`)
        el('phase').textContent = 'Read complete'
    } catch (error) {
        el('phase').textContent = 'Stopped'
        el('status').textContent = `Read stopped: ${error.message}`
        el('status').classList.add('error')
    } finally { await adapterLifecycle?.endOperation?.(); busy = false; update() }
}
async function run(recovery = false, recoveryOptions = {}) {
    if (busy || (recoveryOptions.recoveryPassword !== undefined ? directFlash : recovery ? recoveryFlash : flash).getAttribute('aria-disabled') === 'true') return
    const file = el('firmware-file').files[0], type = select.value
    setSteps('flash')
    busy = true; update(); el('progress-panel').hidden = false
    el('status').classList.remove('error'); el('phase').textContent = 'Flashing'
    try {
        await adapterLifecycle?.beginOperation?.()
        const image = new Uint8Array(await file.arrayBuffer())
        const forceWriteEntire = window.forceWriteEntire === true
        const result = await flashFirmware({ apiFactory, baseURL, type, image, kernelMetadata: kernels[type], onProgress: progress, onBackup: showBackup,
            forceWriteEntire,
            ...recoveryOptions, ...(recovery ? { recoveryBackup: backup } : {}) })
        el('phase').textContent = forceWriteEntire ? 'Complete' : 'Verified'
        el('backup-state').textContent = result.backup ? 'Saved' : 'Not applicable'
        el('status').textContent += ` ${result.writtenBlocks} blocks written, ${result.skippedBlocks} unchanged.`
    } catch (error) {
        el('phase').textContent = 'Stopped'
        el('status').textContent = `Flash stopped: ${error.message}`
        el('status').classList.add('error')
    } finally { await adapterLifecycle?.endOperation?.(); busy = false; restoreBackups(backup); update() }
}
update()
// Complete API client available for browser integrations and diagnostics.
window.ECUFlasherAPI = API

const adapterLifecycle = initExtension(document, () => busy, () => {
    ecuTypes = availableECUTypes()
    const type = select.value
    select.options = ecuTypes.map(value => ({ name: PROFILES[value].label ?? value, value }))
    if (!ecuTypes.includes(type)) select.value = 'E78'
    else update()
})
