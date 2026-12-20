import { PROFILES } from './profiles.js'

export const BACKUP_KEY = 'WiCAN.ShadowBackups'
export function normalizePassword(value) {
    const password = String(value ?? '').trim().replace(/^0x/i, '').toUpperCase()
    if (!/^[0-9A-F]{16}$/.test(password)) throw new Error('Enter the 16 hexadecimal digits of the shadow password')
    if (password.match(/.{4}/g).some(word => word === '0000' || word === 'FFFF'))
        throw new Error('BAM password halfwords must not be 0000 or FFFF')
    return password
}
export function recoveryBackups(storage, type) {
    const saved = JSON.parse(storage.getItem(BACKUP_KEY) || '[]')
    if (!Array.isArray(saved)) throw new Error('Invalid saved recovery backups')
    return saved.filter(backup => backup.type === type)
}
export function addRecoveryBackup(storage, type, password, now = () => new Date()) {
    if (!PROFILES[type]?.bamRamSize || PROFILES[type].recoveryOnly) throw new Error('BAM recovery requires a supported ECU')
    password = normalizePassword(password)
    const saved = JSON.parse(storage.getItem(BACKUP_KEY) || '[]')
    if (!Array.isArray(saved)) throw new Error('Invalid saved recovery backups')
    const existing = saved.find(b => b.type === type && b.password?.toUpperCase() === password)
    if (existing) return existing
    const backup = { type, password, savedAt: now().toISOString(), passwordOnly: true }
    const encoded = JSON.stringify([...saved, backup])
    storage.setItem(BACKUP_KEY, encoded)
    if (storage.getItem(BACKUP_KEY) !== encoded) throw new Error('Recovery backup read-back failed')
    return backup
}
