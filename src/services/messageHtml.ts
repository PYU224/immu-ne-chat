import DOMPurify from 'dompurify'

/** Images stored in the message or profile itself; showing one contacts no server. */
export function isEmbeddedImage(uri: unknown): uri is string {
  return typeof uri === 'string' && /^data:image\//i.test(uri)
}

/**
 * An avatar URL is chosen by the other person. Loading it tells their server this
 * device's IP address and when it was shown, so a remote one needs a followed contact.
 */
export function avatarSource(uri: string | null | undefined, trusted: boolean): string | undefined {
  if (!uri) return undefined
  return trusted || isEmbeddedImage(uri) ? uri : undefined
}

/**
 * Sanitize message HTML. Nothing in the result loads by itself: a remote image
 * becomes a link that opens only when tapped.
 */
export function sanitizeMessageHtml(html: string): string {
  const clean = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed',
      'video', 'audio', 'source', 'track', 'picture'],
    FORBID_ATTR: ['style', 'srcset', 'background', 'poster'],
  })
  if (!/<img/i.test(clean)) return clean
  // DOMParser documents are inert: parsing does not fetch the images.
  const doc = new DOMParser().parseFromString(clean, 'text/html')
  for (const image of Array.from(doc.querySelectorAll('img'))) {
    const src = image.getAttribute('src') ?? ''
    if (isEmbeddedImage(src)) continue
    const label = image.getAttribute('alt')?.trim() || src
    if (/^https?:\/\//i.test(src) && !image.closest('a')) {
      const link = doc.createElement('a')
      link.href = src
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = `🖼 ${label}`
      image.replaceWith(link)
    } else image.replaceWith(doc.createTextNode(label ? `🖼 ${label}` : ''))
  }
  return doc.body.innerHTML
}
