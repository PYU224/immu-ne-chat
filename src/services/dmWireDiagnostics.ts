// Watch only the protocol verb and our short subscription ID. Never parse or log event bodies.
type Report = (stage: string, detail: string) => void
const subscriptions = new Map<string, { report: Report; socket?: number; sawEvent?: boolean }>()
let serial = 0
let socketSerial = 0

export function traceDmRequest(report: Report) {
  const id = 'dm-' + (++serial)
  const start = Date.now()
  subscriptions.set(id, { report: (stage, detail) => report(stage, `request=${id} elapsedMs=${Date.now() - start} ${detail}`) })
  report('request_started', `request=${id}`)
  return { id, close: () => subscriptions.delete(id) }
}

export function tracedRelaySocket(Base: typeof WebSocket, report: Report) {
  return class extends Base {
    private readonly number = ++socketSerial
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      const detail = `relay=${new URL(this.url).origin} socket=${this.number}`
      report('socket_connecting', detail)
      this.addEventListener('open', () => report('socket_open', detail))
      this.addEventListener('close', event => report('socket_closed', detail + ' code=' + event.code))
      this.addEventListener('error', () => report('socket_error', detail))
      this.addEventListener('message', event => {
        if (typeof event.data !== 'string') return
        const match = /^\s*\[\s*"(EVENT|EOSE|CLOSED)"\s*,\s*"(dm-\d+)"/.exec(event.data.slice(0, 128))
        if (!match) return
        const request = subscriptions.get(match[2])
        if (request?.socket !== this.number) return
        if (match[1] === 'EVENT') {
          if (request.sawEvent) return
          request.sawEvent = true
        }
        request.report('relay_frame', `socket=${this.number} type=${match[1]}`)
      })
    }
    override send(data: Parameters<WebSocket['send']>[0]) {
      super.send(data)
      if (typeof data !== 'string') return
      const match = /^\["REQ","(dm-\d+)"/.exec(data.slice(0, 64))
      const request = match && subscriptions.get(match[1])
      if (request) {
        request.socket = this.number
        request.report('req_sent', `socket=${this.number}`)
      }
    }
  }
}
