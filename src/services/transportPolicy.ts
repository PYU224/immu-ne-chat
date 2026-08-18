import { ref, readonly } from 'vue'
import type { TransportMode } from '@/types'
import { debugLogger } from './debugLogger'
import {
  normalizeTransportMode, routesForMode, type TransportRoute,
} from './transportPolicyRules'
export { normalizeTransportMode, routesForMode, type TransportRoute } from './transportPolicyRules'

export interface TransportPolicySnapshot {
  mode: TransportMode
  changedAt: string
  enabled: Record<TransportRoute, boolean>
}

class TransportPolicy {
  private currentMode = ref<TransportMode>('auto')
  private changedAt = new Date().toISOString()
  readonly mode = readonly(this.currentMode)

  configure(modeValue: unknown, source = 'runtime'): TransportPolicySnapshot {
    const mode = normalizeTransportMode(modeValue)
    const previous = this.currentMode.value
    this.currentMode.value = mode
    this.changedAt = new Date().toISOString()
    const snapshot = this.snapshot()
    debugLogger.info('POLICY', `TransportPolicy ${previous} -> ${mode}`,
      `source=${source} enabled=${JSON.stringify(snapshot.enabled)}`)
    debugLogger.trace('INFO', {
      traceId: debugLogger.createTraceId('policy'),
      operation: 'configure_transport_policy',
      stage: 'POLICY_EVALUATED',
      outcome: 'success',
      reason: `${source}:${mode}`,
    })
    return snapshot
  }

  isAllowed(route: TransportRoute): boolean {
    return routesForMode(this.currentMode.value)[route]
  }

  guard(route: TransportRoute, operation: string, traceId?: string, peerPubkey?: string): boolean {
    if (this.isAllowed(route)) return true
    debugLogger.trace('INFO', {
      traceId: traceId ?? debugLogger.createTraceId('blocked'),
      operation,
      stage: 'ROUTE_BLOCKED',
      transport: route,
      peerPubkey,
      outcome: 'skipped',
      reason: `policy=${this.currentMode.value}`,
    })
    return false
  }

  snapshot(): TransportPolicySnapshot {
    return {
      mode: this.currentMode.value,
      changedAt: this.changedAt,
      enabled: routesForMode(this.currentMode.value),
    }
  }
}

export const transportPolicy = new TransportPolicy()
