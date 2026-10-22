/** Relay text is untrusted and may echo a challenge, key, URL token or payload.
 * Emit only allowlisted categories; never include the original error message. */
export function relayFailureCategory(error: unknown): string {
  const value = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const text = value.slice(0, 4096).toLowerCase()
  if (text.includes('no challenge')) return 'no_challenge'
  if (/timed?\s*out|timeout/.test(text)) return 'timeout'
  if (text.includes('auth-required:')) return 'auth_required'
  if (text.includes('banned:')) return 'banned'
  if (text.includes('rate-limited:')) return 'rate_limited'
  if (text.includes('restricted:')) return 'restricted'
  if (text.includes('invalid:')) return 'invalid'
  if (text.includes('blocked:')) return 'blocked'
  if (text.includes('duplicate:')) return 'duplicate'
  if (text.includes('pow:')) return 'pow_required'
  if (text.includes('payment-required:')) return 'payment_required'
  if (/connection|websocket|network|offline/.test(text)) return 'connection_failed'
  if (/denied|rejected|not allowed|forbidden/.test(text)) return 'rejected'
  return 'unknown'
}
