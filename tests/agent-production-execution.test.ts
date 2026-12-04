import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyAgentProductionExecution, type AgentAssetReference, type AgentProductionExecution } from '../src/agent/interaction.ts'

const asset: AgentAssetReference = {
  assetId: 'asset-1',
  productId: 'product-1',
  role: 'main-square',
  path: '/tmp/asset-1.png',
  hash: 'a'.repeat(64),
  width: 1024,
  height: 1024,
}

test('mixed fallback evidence must include the failed cloud call', () => {
  const route: AgentProductionExecution = {
    mode: 'mixed',
    primaryProvider: 'openai-compat',
    routes: [{
      assetId: asset.assetId,
      assetHash: asset.hash,
      providerId: 'comfyui',
      attempts: ['openai-compat', 'comfyui'],
      fallbackUsed: true,
      cloudCalls: 0,
    }],
  }
  assert.throws(() => verifyAgentProductionExecution(route, [asset]), /requires a cloud call/)
  assert.equal(verifyAgentProductionExecution({ ...route, routes: [{ ...route.routes[0]!, cloudCalls: 1 }] }, [asset]).routes[0]!.cloudCalls, 1)
})
