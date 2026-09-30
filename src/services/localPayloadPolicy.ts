/** Local delivery policy. Limit encrypted text, not characters or a single ATT packet. */
export const BLE_MAX_SEALED_TEXT_BYTES = 4 * 1024

export function isAttachmentContent(content: string): boolean {
  return content.startsWith('__IMG__') || content.startsWith('__FILE__')
}

export function canSendTextOverBle(content: string, sealedBytes: number): boolean {
  return !isAttachmentContent(content) && Number.isFinite(sealedBytes)
    && sealedBytes > 0 && sealedBytes <= BLE_MAX_SEALED_TEXT_BYTES
}
