// The standalone V8 isolate has ECMAScript built-ins but no browser DOM.
import { Buffer } from 'buffer/'
globalThis.TextEncoder ??= class {
  encode(text = '') { return Uint8Array.from(Buffer.from(text, 'utf8')) }
}
globalThis.TextDecoder ??= class {
  decode(bytes) { return Buffer.from(bytes).toString('utf8') }
}
