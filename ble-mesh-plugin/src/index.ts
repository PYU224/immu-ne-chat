import { registerPlugin } from '@capacitor/core'
import type { BleMeshPlugin } from './definitions'

const BleMesh = registerPlugin<BleMeshPlugin>('BleMesh', {
  web: () => import('./web').then((m) => new m.BleMeshWeb()),
})

export * from './definitions'
export { BleMesh }
