export const Filesystem = { async writeFile() {} }
export const Directory = { Documents: 'DOCUMENTS' }
export const Encoding = { UTF8: 'utf8' }
export const marked = async (s) => s
export const nostrService = { async sendEncryptedDM() {}, async fetchProfile() { return null } }
export const bleService = { getDeviceAddressByPubkey: () => undefined, getPeersSortedByDistance: () => [] }
export async function transportSend() { return null }
export const useSettingsStore = () => ({ settings: {} })
export async function loadConversations() { return [] }
export async function saveConversations() {}
export async function loadMessages() { return [] }
export async function saveMessages() {}
export const debugLogger = {
  diagnosticId(value) { return String(value) },
  info(){}, warn(){}, error(){}, success(){}, debug(){},
}
