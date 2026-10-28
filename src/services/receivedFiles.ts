import { Capacitor, registerPlugin } from '@capacitor/core'

export interface ReceivedStorageInfo { count: number; bytes: number; snapshot: string }
export interface ReceivedDeletion { count: number; bytes: number; failed: number }
interface ReceivedFilesPlugin {
  getReceivedFileStorage(): Promise<ReceivedStorageInfo>
  deleteReceivedFiles(options: { snapshot: string }): Promise<ReceivedDeletion>
  getMissingReceivedFiles(options: { paths: string[] }): Promise<{ paths: string[] }>
}
const native = registerPlugin<ReceivedFilesPlugin>('WifiAware')
export const receivedFiles = {
  supported: () => Capacitor.getPlatform() === 'android',
  inspect: () => native.getReceivedFileStorage(),
  delete: (snapshot: string) => native.deleteReceivedFiles({ snapshot }),
  async missing(paths: string[]): Promise<string[]> {
    if (!this.supported() || paths.length === 0) return []
    const result: string[] = []
    for (let i = 0; i < paths.length; i += 200) {
      result.push(...(await native.getMissingReceivedFiles({ paths: paths.slice(i, i + 200) })).paths)
    }
    return result
  },
}
