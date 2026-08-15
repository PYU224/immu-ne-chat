// Capacitor Preferences のインメモリ代替。実機の永続化を模す。
export const __store = new Map()
export const Preferences = {
  async get({ key }) { return { value: __store.has(key) ? __store.get(key) : null } },
  async set({ key, value }) { __store.set(key, value) },
  async remove({ key }) { __store.delete(key) },
}
export function __reset() { __store.clear() }
