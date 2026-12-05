/** Momentum scrolling continues after the finger lifts. */
const USER_SCROLL_GRACE_MS = 1000

export interface ChatFollower {
  /** Return to the latest row and resume following, without a smooth animation
   * that would fight later layout changes. */
  jumpToLatest(): void
  stop(): void
}

/** Keep the latest row visible as history, images and the viewport acquire their
 * final sizes. Once the reader scrolls up, leave their position alone.
 *
 * Only real input (touch, wheel, pointer, keys) can stop following. The browser
 * also moves scrollTop by itself: scroll anchoring lowers it when content above
 * the viewport shrinks, and the viewport clamps it when content shrinks. Reading
 * those moves as "the reader scrolled up" left chats one row above the latest. */
export function followChatBottom(viewport: HTMLElement, messages: HTMLElement, onFollow: (following: boolean) => void): ChatFollower {
  let following = true
  let previousTop = viewport.scrollTop
  let pressed = false
  let lastInput = Number.NEGATIVE_INFINITY

  const atBottom = () => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2
  const userDriven = () => pressed || performance.now() - lastInput < USER_SCROLL_GRACE_MS

  function sync() {
    const top = viewport.scrollTop
    if (atBottom()) following = true
    else if (following && userDriven() && top < previousTop) following = false
    if (following && !atBottom()) viewport.scrollTop = viewport.scrollHeight
    previousTop = viewport.scrollTop
    onFollow(following)
  }

  const input = () => { lastInput = performance.now() }
  const press = () => { pressed = true; input() }
  const release = () => { pressed = false; input() }
  // Touch pointers are cancelled once the browser starts panning, while touch
  // events continue, so pointer events only track a dragged mouse scrollbar.
  const mouse = (handler: () => void) => (event: Event) => {
    if ((event as PointerEvent).pointerType === 'mouse') handler()
  }
  const listeners: [string, (event: Event) => void][] = [
    ['scroll', sync], ['wheel', input], ['keydown', input],
    ['touchstart', press], ['touchmove', input], ['touchend', release], ['touchcancel', release],
    ['pointerdown', mouse(press)], ['pointerup', mouse(release)],
  ]

  sync()
  const observer = new ResizeObserver(sync)
  observer.observe(messages)
  observer.observe(viewport)
  for (const [name, listener] of listeners) viewport.addEventListener(name, listener, { passive: true })
  return {
    jumpToLatest() {
      following = true
      sync()
    },
    stop() {
      observer.disconnect()
      for (const [name, listener] of listeners) viewport.removeEventListener(name, listener)
    },
  }
}
