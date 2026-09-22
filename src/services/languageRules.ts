export type AppLanguage = 'en' | 'ja'

/** A saved choice wins; otherwise Japanese devices use Japanese and all others English. */
export function resolveLanguage(saved: unknown, deviceTag?: string | null): AppLanguage {
  if (saved === 'en' || saved === 'ja') return saved
  return typeof deviceTag === 'string' && /^ja(?:[-_]|$)/i.test(deviceTag.trim()) ? 'ja' : 'en'
}
