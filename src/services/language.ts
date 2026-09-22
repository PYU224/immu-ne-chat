import { Device } from '@capacitor/device'
import { resolveLanguage, type AppLanguage } from './languageRules'

export async function initialLanguage(saved: unknown): Promise<AppLanguage> {
  if (saved === 'en' || saved === 'ja') return saved
  try {
    const { value } = await Device.getLanguageTag()
    return resolveLanguage(undefined, value)
  } catch {
    return resolveLanguage(undefined, typeof navigator === 'undefined' ? undefined : navigator.language)
  }
}
