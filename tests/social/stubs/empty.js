export const Filesystem = { async writeFile() {} }
export const Directory = { Documents: 'DOCUMENTS' }
export const Encoding = { UTF8: 'utf8' }
export const marked = async (s) => s
export const nostrService = { isEnabled: () => __outboxHarness.nostrEnabled, setContactRelayHints() {}, async sendEncryptedDM() {}, async fetchProfile() { return null } }
export const bleService = { getDeviceAddressByPubkey: () => undefined, getPeersSortedByDistance: () => [] }
export const __outboxHarness = {
  nostrEnabled: true, allowed: true, calls: [], send: async () => null,
  disk: false, conversations: [], messages: new Map(),
}
export const transportPolicy = { isAllowed: () => __outboxHarness.allowed }
export async function transportSend(...args) { __outboxHarness.calls.push(args); return __outboxHarness.send(...args) }
export const useSettingsStore = () => ({ settings: {} })
export async function loadConversations() { return __outboxHarness.disk ? structuredClone(__outboxHarness.conversations) : [] }
export const historyIncomplete = () => false
export async function saveConversations(rows) { if(__outboxHarness.disk) __outboxHarness.conversations=JSON.parse(JSON.stringify(rows)) }
export async function loadMessages(id) { return structuredClone(__outboxHarness.disk ? __outboxHarness.messages.get(id) ?? [] : []) }
export const __messageWrites = { fail: 0, calls: 0, rows: [] }
export async function saveMessages(_id, rows) {
  __messageWrites.calls++
  if (__messageWrites.fail > 0) { __messageWrites.fail--; throw new Error('disk failure') }
  __messageWrites.rows = JSON.parse(JSON.stringify(rows))
  if(__outboxHarness.disk) __outboxHarness.messages.set(_id, JSON.parse(JSON.stringify(rows)))
}
export const debugLogger = {
  diagnosticId(value) { return String(value) },
  trace(){}, info(){}, warn(){}, error(){}, success(){}, debug(){},
}



export const __storageHarness = { missing: [], cancelled: [], cancel: async () => {} }
export const receivedFiles = { async missing(paths) { return paths.filter(p => __storageHarness.missing.includes(p)) } }
export async function cancelNativeText(peer, mid) { __storageHarness.cancelled.push([peer,mid]); await __storageHarness.cancel(peer,mid) }
