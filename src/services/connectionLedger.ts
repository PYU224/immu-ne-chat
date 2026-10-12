import { Preferences } from '@capacitor/preferences'

export const CONNECTION_TTL = 24 * 60 * 60_000
export interface ConnectionIdentity { requestId: string; createdAt: number; expiresAt: number }
export interface ConnectionRequest extends ConnectionIdentity {
  fromPubkey: string
  fromDeviceAddress?: string
  displayName: string
  handle: string
  avatarUri?: string
  transport: 'ble' | 'nostr'
}
interface Outgoing extends ConnectionIdentity { status: 'pending' | 'sent' | 'accepted' | 'rejected'; route?: string }
interface Incoming { request: ConnectionRequest; decision?: boolean; sent: boolean; attempts: number; lastAttempt: number }
interface State { outgoing: Record<string, Outgoing>; incoming: Record<string, Incoming> }
type Storage = Pick<typeof Preferences, 'get' | 'set'>
const validId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(s)

/** Account-scoped, serialized durable state. Following alone is never consent. */
export class ConnectionLedger {
  private queue: Promise<unknown> = Promise.resolve()
  constructor(private storage: Storage = Preferences, private now = Date.now,
    private id = () => `cr_${crypto.randomUUID()}`) {}

  private edit<T>(owner: string, fn: (state: State) => T): Promise<T> {
    const task = this.queue.then(async () => {
      if (!/^[0-9a-f]{64}$/.test(owner)) throw new Error('No account')
      const key = `immunechat_connections_v1:${owner}`
      const { value } = await this.storage.get({ key })
      let state: State = { outgoing: {}, incoming: {} }
      try { if (value) state = JSON.parse(value) } catch { /* recover corrupt data */ }
      state.outgoing ??= {}; state.incoming ??= {}
      for (const [p, v] of Object.entries(state.outgoing)) if (!v || v.expiresAt <= this.now()) delete state.outgoing[p]
      for (const [p, v] of Object.entries(state.incoming)) if (!v?.request || v.request.expiresAt <= this.now()) delete state.incoming[p]
      const result = fn(state)
      await this.storage.set({ key, value: JSON.stringify(state) })
      return result
    })
    this.queue = task.catch(() => {})
    return task
  }
  begin(owner: string, peer: string): Promise<Outgoing> {
    return this.edit(owner, s => {
      if (!/^[0-9a-f]{64}$/.test(peer) || owner === peer) throw new Error('Invalid peer')
      const old = s.outgoing[peer]
      if (old && (old.status === 'pending' || old.status === 'sent')) return old
      if (Object.keys(s.outgoing).length >= 256) throw new Error('Too many pending connections')
      return s.outgoing[peer] = { requestId: this.id(), createdAt: this.now(), expiresAt: this.now() + CONNECTION_TTL, status: 'pending' }
    })
  }
  markSent(owner: string, peer: string, id: string, route: string) {
    return this.edit(owner, s => { const v = s.outgoing[peer]; if (v?.requestId === id && v.status === 'pending') { v.status = 'sent'; v.route = route } })
  }
  matches(owner: string, peer: string, id?: string): Promise<boolean> {
    return this.edit(owner, s => { const v = s.outgoing[peer]; return !!v && v.requestId === id && (v.status === 'pending' || v.status === 'sent') })
  }
  finish(owner: string, peer: string, id: string, accepted: boolean) {
    return this.edit(owner, s => { const v = s.outgoing[peer]; if (v?.requestId === id) v.status = accepted ? 'accepted' : 'rejected' })
  }
  status(owner: string, peer: string) { return this.edit(owner, s => s.outgoing[peer]?.status ?? 'saved') }
  receive(owner: string, req: ConnectionRequest): Promise<Incoming | null> {
    return this.edit(owner, s => {
      if (!/^[0-9a-f]{64}$/.test(req.fromPubkey) || req.fromPubkey === owner ||
          !validId(req.requestId) || !Number.isFinite(req.createdAt) || !Number.isFinite(req.expiresAt) ||
          req.expiresAt <= this.now() || req.createdAt > this.now() + 5 * 60_000 ||
          req.expiresAt > req.createdAt + CONNECTION_TTL) return null
      const key = `${req.fromPubkey}:${req.requestId}`
      const old = s.incoming[key]
      if (old) { old.request.fromDeviceAddress = req.fromDeviceAddress ?? old.request.fromDeviceAddress; old.request.transport = req.transport; return old }
      if (Object.keys(s.incoming).length >= 256) throw new Error('Connection inbox full')
      const request = { ...req, displayName: String(req.displayName ?? '').slice(0,128), handle: String(req.handle ?? '').slice(0,64) }
      return s.incoming[key] = { request, sent: false, attempts: 0, lastAttempt: 0 }
    })
  }
  decide(owner: string, req: ConnectionRequest, accepted: boolean) {
    return this.edit(owner, s => {
      const v = s.incoming[`${req.fromPubkey}:${req.requestId}`]
      if (!v) throw new Error('Connection request expired')
      if (v.decision !== undefined && v.decision !== accepted) throw new Error('Connection decision already saved')
      v.decision = accepted
    })
  }
  reserveReply(owner: string, req: ConnectionRequest, manual: boolean) {
    return this.edit(owner, s => {
      const v = s.incoming[`${req.fromPubkey}:${req.requestId}`]
      if (!v || v.decision === undefined) return false
      // Replayed relay events cannot generate unlimited new response events.
      if (!manual && (v.attempts >= 3 || (v.lastAttempt > 0 && this.now() - v.lastAttempt < 15_000))) return false
      v.attempts++; v.lastAttempt = this.now(); return true
    })
  }
  replied(owner: string, req: ConnectionRequest) {
    return this.edit(owner, s => { const v = s.incoming[`${req.fromPubkey}:${req.requestId}`]; if (v) v.sent = true })
  }
  decisionIs(owner: string, req: ConnectionRequest, accepted: boolean) {
    return this.edit(owner, s => s.incoming[`${req.fromPubkey}:${req.requestId}`]?.decision === accepted)
  }
  pendingIncoming(owner: string) { return this.edit(owner, s => Object.values(s.incoming).filter(v => v.decision === undefined || !v.sent)) }
  cancelPeer(owner: string, peer: string) {
    return this.edit(owner, s => {
      delete s.outgoing[peer]
      // Keep tombstones, so replay cannot resurrect an explicitly removed relationship.
      for (const v of Object.values(s.incoming)) if (v.request.fromPubkey === peer) { v.decision = false; v.sent = true; v.attempts = 3 }
    })
  }
}
export const connectionLedger = new ConnectionLedger()
