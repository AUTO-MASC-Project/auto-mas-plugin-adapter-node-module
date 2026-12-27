import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { nodeModule } from './lib/node-module.ts'

export default function createFeature() {
  return adapterFeature(nodeModule)
}
