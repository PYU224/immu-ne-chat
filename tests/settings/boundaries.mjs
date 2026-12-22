// Only platform boundaries are mocked; storage migration and the Pinia store are real.
export const environment = `
export const state = { value: null, gets: 0, puts: [], release: null, hold: false, fail: false };
export const Preferences = {
  async get() { state.gets++; return { value: state.value } },
  async set({value}) {
    state.puts.push(value);
    if (state.hold) await new Promise(resolve => { state.release = resolve });
    if (state.fail) { state.fail = false; throw Error('disk unavailable') }
    state.value = value;
  }, async remove() {},
};
export const Device = { async getLanguageTag() { return {value:'en-US'} } };
export const SecureKey = {};
export async function ensureDb() { return false }
export const dbLoadConversations = () => [];
export const dbSaveConversations = () => {};
export const dbLoadMessages = () => [];
export const dbSaveMessages = () => {};
export const dbAppendMessage = () => {};
export const dbHistoryIncomplete=()=>false,dbWipeAll = () => {};
`;
export function boundaries(browser = false) {
  return { name: 'platform-boundaries', setup(b) {
    b.onResolve({ filter: /^(@capacitor\/(device|preferences)|@\/plugins\/SecureKey|\.\/db)$/ }, () => ({path:'platform',namespace:'test'}))
    b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ loader: 'js', contents: browser
      ? environment.replace('return { value: state.value }', "return { value: localStorage.getItem('settings') }").replace('state.value = value;', "localStorage.setItem('settings', value); state.value = value;")
      : environment }))
  }}
}
