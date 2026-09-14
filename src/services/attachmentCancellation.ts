/** Transfer IDs are single-use. Keep terminal offers for ten minutes to absorb delayed NAN packets. */
export class AttachmentOffers {
  private entries = new Map<string, { expires: number; cancelled: boolean; dismiss?: () => Promise<unknown> }>()
  constructor(private now = () => Date.now()) {}
  private key(peer: string, gid: string) { return peer + ':' + gid }
  private prune() {
    for (const [key, value] of this.entries) {
      if (!value.dismiss && value.expires <= this.now()) this.entries.delete(key)
    }
  }
  begin(peer: string, gid: string): boolean {
    this.prune()
    const key = this.key(peer, gid)
    if (this.entries.has(key) || this.entries.size >= 512) return false
    this.entries.set(key, { expires: this.now() + 600_000, cancelled: false })
    return true
  }
  cancelled(peer: string, gid: string) {
    return this.entries.get(this.key(peer, gid))?.cancelled === true
  }
  async bind(peer: string, gid: string, dismiss: () => Promise<unknown>) {
    const entry = this.entries.get(this.key(peer, gid))
    if (!entry) return
    entry.dismiss = dismiss
    if (entry.cancelled) await dismiss()
  }
  unbind(peer: string, gid: string) {
    const entry = this.entries.get(this.key(peer, gid))
    if (entry) { entry.dismiss = undefined; entry.expires = this.now() + 600_000 }
  }
  async cancel(peer: string, gid: string) {
    this.prune()
    const key = this.key(peer, gid)
    let entry = this.entries.get(key)
    if (!entry) {
      if (this.entries.size >= 512) return
      entry = { expires: this.now() + 600_000, cancelled: true }
      this.entries.set(key, entry)
    }
    entry.cancelled = true
    entry.expires = this.now() + 600_000
    await entry.dismiss?.()
  }
}

export function acceptsAttachmentUpdate(current?: string, next?: string): boolean {
  return !next || (current !== 'complete' && current !== 'cancelled') || current === next
}

export async function verifyAttachmentCancel(fileKey: string, gid: string, sender: string, auth: string) {
  try {
    if (!/^[A-Za-z0-9_.:-]{1,48}$/.test(gid) || !/^[0-9a-f]{64}$/.test(sender)) return false
    const rawKey = Uint8Array.from(atob(fileKey), c => c.charCodeAt(0))
    const signature = Uint8Array.from(atob(auth), c => c.charCodeAt(0))
    if (rawKey.length !== 32 || signature.length !== 32) return false
    const key = await crypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
    return await crypto.subtle.verify('HMAC', key, signature,
      new TextEncoder().encode('immunechat-file-cancel-v1:' + gid + ':' + sender))
  } catch { return false }
}
