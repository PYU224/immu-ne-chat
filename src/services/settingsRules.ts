import type { AppSettings, Theme } from '@/types'

/** Old releases saved both theme:'system' and darkMode. Honor that explicit
 * toggle once, then persist only the canonical theme field. */
export function normalizeSettings(settings: AppSettings): AppSettings {
  const result = { ...settings }
  if (typeof result.darkMode === 'boolean') result.theme = result.darkMode ? 'dark' : 'light'
  delete result.darkMode
  if (!['system', 'light', 'dark'].includes(result.theme)) result.theme = 'system'
  const range = Number(result.discoveryRangeKm)
  result.discoveryRangeKm = Number.isFinite(range) ? Math.max(5, Math.min(40, Math.round(range / 5) * 5)) : 10
  if (![0, 30, 90, 180, 365].includes(result.logRetentionDays ?? 30)) result.logRetentionDays = 30
  return result
}

export function isDarkTheme(theme: Theme, systemDark: boolean): boolean {
  return theme === 'dark' || (theme === 'system' && systemDark)
}

export function pendingRetentionMs(hours: number | null | undefined): number {
  return hours === null ? Number.MAX_SAFE_INTEGER : Math.max(0, hours ?? 24) * 3600000
}
