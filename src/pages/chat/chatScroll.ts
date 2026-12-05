/** Keep the latest row visible as history, images and the viewport acquire their
 * final sizes. Once the reader scrolls up, leave their position alone. */
export function followChatBottom(viewport: HTMLElement, messages: HTMLElement, onFollow: (following: boolean) => void) {
  let following = true
  let previousTop = viewport.scrollTop

  function updatePosition() {
    const top = viewport.scrollTop
    if (viewport.scrollHeight - top - viewport.clientHeight <= 2) following = true
    else if (top < previousTop) following = false
    previousTop = top
    onFollow(following)
  }

  function align() {
    // Native scrolling can precede the delivery of the scroll event.
    updatePosition()
    if (following) {
      viewport.scrollTop = viewport.scrollHeight
      previousTop = viewport.scrollTop
    }
  }

  align()
  const observer = new ResizeObserver(align)
  observer.observe(messages)
  observer.observe(viewport)
  viewport.addEventListener('scroll', updatePosition, { passive: true })
  return () => {
    observer.disconnect()
    viewport.removeEventListener('scroll', updatePosition)
  }
}
