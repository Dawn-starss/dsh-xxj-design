import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { getCategoryProfile } from '../category/profile.ts'
import { sha256 } from '../core/hash.ts'
import { publishInputFileSchema } from '../core/schemas.ts'
import type { AssetSpec, AttributeCandidate, CategoryProfile, GenerationRequest, GenerationResult, ImageProvider, LearningSummary, ProductFacts, PublishInputFile, PublishPreflightReport, ReviewReport, SkuClassification, StructuredPrompt, StylePlanningContext } from '../core/types.ts'
import { openLearningStore } from '../learning/store.ts'
import { getStylePlanningContext, recordDirectionChoice, recordPipelineLearning, recordStyleFeedback } from '../learning/service.ts'
import { buildStructuredPrompt } from '../prompt/builder.ts'
import { SharpProvider } from '../providers/sharpProvider.ts'
import { ComfyProvider } from '../providers/comfyProvider.ts'
import { RoutedProvider } from '../providers/router.ts'
import { analyzeProductImage, toProductFacts } from '../product/imageAnalysis.ts'
import { reviewAsset } from '../review/rules.ts'
import { buildAttributeCandidates, confirmAttributes } from '../publish/attributes.ts'
import { buildPublishPreflight } from '../publish/preflight.ts'
import { persistPublishPreflight } from '../publish/preflightStore.ts'
import { buildSkuClassifications } from '../publish/skuClassification.ts'
import { planAssets } from '../strategy/assetPlanner.ts'

export type ProviderMode = 'sharp' | 'comfyui' | 'auto'
type CountedProvider = ImageProvider & { getCallCount(): number }

export interface SharpPipelineInput {
  imagePath: string
  outputDir: string
  productId?: string
  categoryId?: string
  headline?: string
  subline?: string
  mainCount?: number
  detailCount?: number
  includeWhiteBackground?: boolean
  providerMode?: ProviderMode | undefined
  comfyuiUrl?: string | undefined
  comfyuiWorkflowPath?: string | undefined
  providerRequestTimeoutMs?: number | undefined
  providerPollIntervalMs?: number | undefined
  providerPollTimeoutMs?: number | undefined
  fallbackToSharp?: boolean | undefined
  publishInput?: PublishInputFile
  dataDir?: string
  databasePath?: string
  learningEnabled?: boolean
  directionChoice?: {
    candidateId: string
    selected: boolean
    feedback?: string | undefined
  }
  styleFeedback?: {
    assetId: string
    styleId: string
    outcome: 'accepted' | 'rejected' | 'needs-work'
    score?: number | undefined
    note?: string | undefined
  }
}

export interface SharpPipelineResult {
  productFacts: ProductFacts
  categoryProfile: CategoryProfile
  assets: AssetSpec[]
  prompts: StructuredPrompt[]
  generations: GenerationResult[]
  reviews: ReviewReport[]
  attributeCandidates: AttributeCandidate[]
  skuClassifications: SkuClassification[]
  publishPreflight: PublishPreflightReport
  stylePlanningContext: StylePlanningContext
  learning: LearningSummary
  outputDir: string
  createdAt: string
  providerMode: ProviderMode
  usage: {
    attempts: number
    successes: number
    cloudCalls: number
    providerCalls: number
  }
}

function emptyLearningSummary(): LearningSummary {
  return {
    databasePath: '',
    promptRuns: 0,
    generationRuns: 0,
    preferences: 0,
    appearanceEntries: 0,
    directionChoices: 0,
    styleFeedback: 0,
    events: 0,
  }
}

export async function runSharpPipeline(input: SharpPipelineInput): Promise<SharpPipelineResult> {
  const imagePath = resolve(input.imagePath)
  const outputDir = resolve(input.outputDir)
  const publishInput = publishInputFileSchema.parse(input.publishInput ?? {})
  const analysis = await analyzeProductImage({
    imagePath,
    ...(input.productId ? { productId: input.productId } : {}),
    ...(publishInput.userFacts ? { userFacts: publishInput.userFacts } : {}),
  })
  const productFacts: ProductFacts = {
    ...toProductFacts(analysis, input.productId),
    skuMetadata: publishInput.skuMetadata ?? [],
  }
  const categoryProfile = getCategoryProfile(input.categoryId)
  const pendingAttributeCandidates = buildAttributeCandidates({ categoryProfile, productFacts })
  const attributeCandidates = confirmAttributes(pendingAttributeCandidates, publishInput.attributeDecisions ?? [])
  const skuClassifications = buildSkuClassifications({
    categoryProfile,
    skuMetadata: productFacts.skuMetadata,
    decisions: publishInput.skuClassificationDecisions,
  })
  const learningEnabled = input.learningEnabled ?? true
  const store = learningEnabled
    ? openLearningStore({
        ...(input.dataDir ? { dataDir: input.dataDir } : {}),
        ...(input.databasePath ? { databasePath: input.databasePath } : {}),
      })
    : undefined

  try {
    const stylePlanningContext = store
      ? getStylePlanningContext(store, categoryProfile.categoryId)
      : { reasons: [] }
    const assets = planAssets(productFacts, categoryProfile, {
      ...(input.mainCount !== undefined ? { mainCount: input.mainCount } : {}),
      ...(input.detailCount !== undefined ? { detailCount: input.detailCount } : {}),
      ...(input.includeWhiteBackground !== undefined ? { includeWhiteBackground: input.includeWhiteBackground } : {}),
      ...(input.headline ? { headline: input.headline } : {}),
      ...(input.subline ? { subline: input.subline } : {}),
      ...(stylePlanningContext.preferredStyleDirectionId
        ? { preferredStyleDirectionId: stylePlanningContext.preferredStyleDirectionId }
        : {}),
    })
    await mkdir(outputDir, { recursive: true })
    const providerMode = input.providerMode ?? 'sharp'
    const sharpProvider = new SharpProvider({ outputDir })
    const fallbackEnabled = input.fallbackToSharp ?? true
    const provider: CountedProvider = providerMode === 'sharp'
      ? sharpProvider
      : new RoutedProvider({
          primary: new ComfyProvider({
            outputDir,
            ...(input.comfyuiUrl ? { baseUrl: input.comfyuiUrl } : {}),
            ...(input.comfyuiWorkflowPath ? { workflowPath: input.comfyuiWorkflowPath } : {}),
            ...(input.providerRequestTimeoutMs !== undefined ? { requestTimeoutMs: input.providerRequestTimeoutMs } : {}),
            ...(input.providerPollIntervalMs !== undefined ? { pollIntervalMs: input.providerPollIntervalMs } : {}),
            ...(input.providerPollTimeoutMs !== undefined ? { pollTimeoutMs: input.providerPollTimeoutMs } : {}),
          }),
          fallback: sharpProvider,
          fallbackEnabled,
        })
    const prompts: StructuredPrompt[] = []
    const generations: GenerationResult[] = []
    const reviews: ReviewReport[] = []
    const sourceHash = analysis.sourceImage.hash

    for (const asset of assets) {
      const prompt = buildStructuredPrompt(asset, productFacts, categoryProfile)
      const request: GenerationRequest = {
        idempotencyKey: (providerMode === 'sharp' ? 'sharp_' : 'routed_') + sha256(JSON.stringify({ assetId: asset.id, prompt, sourceHash })).slice(0, 32),
        assetSpec: asset,
        sourceImages: [imagePath],
        prompt,
        providerId: provider.id,
        ...(providerMode !== 'sharp' ? { workflowId: 'product-fidelity-v1' } : {}),
        budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: providerMode !== 'sharp' && fallbackEnabled ? 2 : 1 },
        privacy: { allowUpload: false },
      }
      const generation = await provider.generate(request, {})
      const outputPath = generation.outputPaths[0]
      if (!outputPath) throw new Error('SharpProvider returned no output path for ' + asset.id)
      const review = await reviewAsset(asset, outputPath)
      prompts.push(prompt)
      generations.push(generation)
      reviews.push(review)
    }

    const usage = {
      attempts: generations.reduce((total, item) => total + item.usage.attempts, 0),
      successes: generations.reduce((total, item) => total + item.usage.successes, 0),
      cloudCalls: generations.reduce((total, item) => total + item.usage.cloudCalls, 0),
      providerCalls: provider.getCallCount(),
    }
    const publishPreflight = buildPublishPreflight({
      categoryProfile,
      attributeCandidates,
      skuMetadata: productFacts.skuMetadata,
      skuClassifications,
      assets,
      reviews,
      title: publishInput.title,
      logistics: publishInput.logistics,
    })
    const createdAt = new Date().toISOString()
    if (store) {
      recordPipelineLearning({
        store,
        productId: productFacts.productId,
        categoryId: categoryProfile.categoryId,
        assets,
        prompts,
        generations,
        reviews,
        sourceHash,
        createdAt,
      })
      if (input.directionChoice) {
        recordDirectionChoice(store, {
          id: 'direction_' + sha256(JSON.stringify({
            productId: productFacts.productId,
            candidateId: input.directionChoice.candidateId,
            selected: input.directionChoice.selected,
            feedback: input.directionChoice.feedback ?? '',
            categoryId: categoryProfile.categoryId,
          })).slice(0, 24),
          productId: productFacts.productId,
          categoryId: categoryProfile.categoryId,
          ...input.directionChoice,
        })
      }
      if (input.styleFeedback) {
        recordStyleFeedback(store, {
          id: 'feedback_' + sha256(JSON.stringify({
            assetId: input.styleFeedback.assetId,
            styleId: input.styleFeedback.styleId,
            outcome: input.styleFeedback.outcome,
            score: input.styleFeedback.score ?? null,
            note: input.styleFeedback.note ?? '',
          })).slice(0, 24),
          categoryId: categoryProfile.categoryId,
          ...input.styleFeedback,
        })
      }
    }
    const learning = store ? store.getLearningSummary() : emptyLearningSummary()
    const manifest = {
      schemaVersion: 4,
      providerMode,
      productFacts,
      categoryProfile,
      assets,
      prompts,
      generations,
      reviews,
      attributeCandidates,
      skuClassifications,
      publishPreflight,
      stylePlanningContext,
      learning,
      usage,
      sourceImagePath: imagePath,
      outputDir,
      createdAt,
    }
    await Promise.all([
      writeFile(resolve(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8'),
      writeFile(resolve(outputDir, 'prompts.json'), JSON.stringify(assets.map((asset, index) => ({ assetId: asset.id, prompt: prompts[index] })), null, 2), 'utf8'),
      writeFile(resolve(outputDir, 'review.json'), JSON.stringify(reviews, null, 2), 'utf8'),
      persistPublishPreflight(outputDir, publishPreflight, createdAt),
    ])
    return {
      productFacts,
      categoryProfile,
      assets,
      prompts,
      generations,
      reviews,
      attributeCandidates,
      skuClassifications,
      publishPreflight,
      stylePlanningContext,
      learning,
      outputDir,
      createdAt,
      providerMode,
      usage,
    }
  } finally {
    store?.close()
  }
}
