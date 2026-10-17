export function logCutoff(days: number, now = Date.now()): number {
  return days > 0 ? now - days * 86400000 : -Infinity
}

export function expiredLogFile(name: string, cutoff: number): boolean {
  const match = /^immunechat-debug-session-([0-9a-z]+)-.*\.ndjson$/.exec(name)
  return !!match && parseInt(match[1], 36) < cutoff
}
