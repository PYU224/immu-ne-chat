export const Capacitor = { getPlatform: () => 'android' }
export const Preferences = { async get() { return { value: null } }, async keys() { return { keys: [] } }, async remove() {}, async set() {} }
export const debugLogger = { info() {}, warn() {}, error() {}, success() {}, debug() {} }
