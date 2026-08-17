import type { TransportMode } from '@/types'

export type TransportRoute = 'ble' | 'aware' | 'nostr'

const VALID_MODES = new Set<TransportMode>([
  'auto', 'local-only', 'ble-only', 'wifi-aware-only', 'nostr-only',
])

export function normalizeTransportMode(value: unknown): TransportMode {
  return typeof value === 'string' && VALID_MODES.has(value as TransportMode)
    ? value as TransportMode
    : 'auto'
}

export function routesForMode(modeValue: unknown): Record<TransportRoute, boolean> {
  const mode = normalizeTransportMode(modeValue)
  return {
    ble: mode === 'auto' || mode === 'local-only' || mode === 'ble-only',
    aware: mode === 'auto' || mode === 'local-only' || mode === 'wifi-aware-only',
    nostr: mode === 'auto' || mode === 'nostr-only',
  }
}
