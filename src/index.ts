import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { createPublishedNodes } from './shared/blockly.ts'
import { database, type FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { nodeModule } from './lib/node-module.ts'

export default function createFeature({ dataDir }: FeatureRuntime) {
  return adapterFeature(nodeModule, { inject: ['mas.database'], provide: ['mas.published-nodes'], apply(ctx) {
    ctx.provide('mas.published-nodes', createPublishedNodes(database(ctx), dataDir))
  } })
}
