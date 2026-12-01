import { sha256 } from '../core/hash.ts'
import type {
  GenerationRequest,
  GenerationResult,
  ImageProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
} from './types.ts'

export class FakeProvider implements ImageProvider {
  readonly id = 'fake'
  readonly capabilities: ProviderCapabilities = {
    referenceImages: true,
    imageToImage: true,
    maskInpaint: false,
    textRendering: false,
    maxBatch: 1,
    supportedRatios: ['1:1', '4:5', '3:4', '16:9', '9:16'],
    localOnly: true,
  }

  private callCount = 0
  private readonly cache = new Map<string, GenerationResult>()

  async healthcheck(): Promise<ProviderHealth> {
    return { ok: true, detail: 'Fake provider is local and deterministic' }
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    const cached = this.cache.get(request.idempotencyKey)
    if (cached) return structuredClone(cached)

    this.callCount += 1
    const seed = request.seed ?? 1
    const promptHash = sha256(JSON.stringify(request.prompt))
    const outputPath = 'fake://' + request.assetSpec.id + '/' + promptHash.slice(0, 12) + '-' + seed + '.png'
    const result: GenerationResult = {
      assetId: request.assetSpec.id,
      providerId: this.id,
      model: 'fake-deterministic-v1',
      seed,
      outputPaths: [outputPath],
      editableLayers: ['headline', 'subline', 'specs'],
      usage: {
        attempts: 1,
        successes: 1,
        cloudCalls: 0,
      },
      warnings: [],
      provenance: {
        inputHashes: request.sourceImages.map((source) => sha256(source)),
        promptVersion: 'fake-v1',
        createdAt: (context.now?.() ?? new Date()).toISOString(),
      },
    }
    this.cache.set(request.idempotencyKey, structuredClone(result))
    return result
  }

  getCallCount(): number {
    return this.callCount
  }

  clearCache(): void {
    this.cache.clear()
    this.callCount = 0
  }
}
