export const Filesystem = { async writeFile() {} }
export const Directory = { Documents: 'DOCUMENTS' }
export const Encoding = { UTF8: 'utf8' }
export const marked = async (s) => s
export const nostrService = { setContactRelayHints() {}, async sendEncryptedDM() {}, async fetchProfile() { return null } }
export const bleService = { getDeviceAddressByPubkey: () => undefined, getPeersSortedByDistance: () => [] }
export async function transportSend() { return null }
export const useSettingsStore = () => ({ settings: {} })
export async function loadConversations() { return [] }
export async function saveConversations() {}
export async function loadMessages() { return [] }
export const __messageWrites = { fail: 0, calls: 0, rows: [] }
export async function saveMessages(_id, rows) {
  __messageWrites.calls++
  if (__messageWrites.fail > 0) { __messageWrites.fail--; throw new Error('disk failure') }
  __messageWrites.rows = JSON.parse(JSON.stringify(rows))
}
export const debugLogger = {
  diagnosticId(value) { return String(value) },
  trace(){}, info(){}, warn(){}, error(){}, success(){}, debug(){},
}

