import { canonicalJson, signCanonicalPayload, verifyCanonicalPayloadSignature } from './stateSigning.ts'
import { readFileSync } from 'node:fs'
import { open, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import sharp from 'sharp'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { categoryProfileSchema, productFactsSchema } from '../core/schemas.ts'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import { buildDirectionCandidates, type DirectionCandidate } from '../strategy/directionCandidates.ts'
import { normalizeAgentProductAnalyses } from './productAnalysisValidation.ts'
import {
  agentDirectionSampleEvidenceSchema,
  assertVerifiedAgentDirectionSampleEvidence,
  verifyAgentDirectionSampleEvidence,
  type VerifiedAgentDirectionSampleEvidence,
} from './directionSampleEvidence.ts'
import { verifyAgentPackagePath, verifyAgentPackagePathSync } from './packageArchive.ts'
import {
  agentDeliveryContractSchema,
  assertAgentAssetsMatchDelivery,
  assertAgentDeliveryMatchesState,
  bindAgentDeliveryAssets,
  type AgentDeliveryContract,
} from './delivery.ts'
import { computeAgentDirectionSamplePixelHash, directionSampleScorerMetadataSchema, verifyAgentDirectionSampleScorerMetadata } from './directionSampleScorer.ts'

export const AGENT_TASK_SCHEMA_VERSION = 8 as const
export const LEGACY_AGENT_TASK_SCHEMA_VERSION = 6 as const
export const PREVIOUS_AGENT_TASK_SCHEMA_VERSION = 7 as const
export const AGENT_DIRECTION_SAMPLE_COUNT = 3 as const
export const AGENT_DIRECTION_MIN_SCORE = 70 as const
export const AGENT_DIRECTION_MIN_FIDELITY = 80 as const

const nonEmptyString = z.string().trim().min(1)
const nonNegativeInt = z.number().int().nonnegative()
const positiveInt = z.number().int().positive()
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)
const trustedTaskStates = new WeakSet<object>()
const verifiedSampleReviews = new WeakSet<object>()
const verifiedSampleReviewBindings = new WeakMap<object, { sourceImageHash?: string; candidateIds: string[] }>()
const verifiedAssetReferences = new WeakSet<object>()
const verifiedProductionRuns = new WeakSet<object>()
const verifiedSourceImages = new WeakSet<object>()
const verifiedPackageManifests = new WeakSet<object>()
const taskStateBrand = Symbol('AgentTaskState')
const verifiedReviewsBrand = Symbol('VerifiedDirectionSampleReviews')
const verifiedAssetsBrand = Symbol('VerifiedAgentAssetReferences')
const verifiedProductionRunBrand = Symbol('VerifiedAgentProductionRun')
const verifiedSourceImagesBrand = Symbol('VerifiedAgentSourceImages')
const verifiedPackageManifestBrand = Symbol('VerifiedAgentPackageManifest')

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

export const agentWorkPhaseSchema = z.enum([
  'intake',
  'analysis',
  'direction-sampling',
  'direction-selection',
  'awaiting-user',
  'production',
  'review',
  'packaging',
])
export const agentResumePhaseSchema = z.enum([
  'analysis',
  'direction-sampling',
  'direction-selection',
  'review',
])
export const agentTaskPhaseSchema = z.enum([
  ...agentWorkPhaseSchema.options,
  'completed',
  'failed',
])

export const agentSourceImageSchema = z.object({
  id: nonEmptyString,
  path: nonEmptyString,
  hash: sha256Hex,
  width: positiveInt,
  height: positiveInt,
}).strict()

export const productGroupSchema = z.object({
  id: nonEmptyString,
  productId: nonEmptyString,
  sourceImageIds: z.array(nonEmptyString).min(1),
  primaryImageId: nonEmptyString,
  status: z.literal('grouped'),
}).strict()

export const blockingQuestionSchema = z.object({
  id: nonEmptyString,
  productId: nonEmptyString.optional(),
  code: nonEmptyString,
  kind: z.enum(['product-identity', 'product-fact', 'brand-direction', 'platform-requirement', 'budget', 'other']),
  question: nonEmptyString,
  required: z.boolean(),
  choices: z.array(nonEmptyString).optional(),
  answer: nonEmptyString.optional(),
}).strict()

export const directionScoresSchema = z.object({
  productFidelity: z.number().min(0).max(100),
  brandFit: z.number().min(0).max(100),
  platformReadability: z.number().min(0).max(100),
  composition: z.number().min(0).max(100),
  differentiation: z.number().min(0).max(100),
}).strict()

export const directionSampleReviewSchema = z.object({
  candidateId: nonEmptyString,
  sampleSetId: nonEmptyString,
  imagePath: nonEmptyString,
  imageHash: sha256Hex,
  width: positiveInt,
  height: positiveInt,
  scores: directionScoresSchema,
  issues: z.array(z.string()),
  scorer: directionSampleScorerMetadataSchema,
}).strict()

export const directionDecisionSchema = z.object({
  status: z.enum(['selected', 'blocked']),
  candidateId: nonEmptyString.optional(),
  selectionMethod: z.enum(['automatic-five-dimension-score', 'explicit-user-override']).optional(),
  reason: nonEmptyString,
  totalScore: z.number().min(0).max(500).optional(),
  scores: directionScoresSchema.optional(),
  ranking: z.array(z.object({
    candidateId: nonEmptyString,
    totalScore: z.number().min(0).max(500),
    passed: z.boolean(),
  }).strict()),
}).strict()

export const agentAssetReferenceSchema = z.object({
  assetId: nonEmptyString,
  productId: nonEmptyString,
  role: nonEmptyString,
  path: nonEmptyString,
  hash: sha256Hex,
  width: positiveInt,
  height: positiveInt,
}).strict()

export const agentPackageManifestSchema = z.object({
  schemaVersion: z.literal(AGENT_TASK_SCHEMA_VERSION),
  taskId: nonEmptyString,
  baseRevision: positiveInt,
  baseStateHash: sha256Hex,
  packagePath: nonEmptyString,
  packageHash: sha256Hex,
  createdAt: nonEmptyString,
  reviewStatus: z.literal('passed'),
  productIds: z.array(nonEmptyString).min(1),
  assets: z.array(agentAssetReferenceSchema).min(1),
  warnings: z.array(nonEmptyString).optional(),
}).strict()

export type AgentPackageManifest = z.infer<typeof agentPackageManifestSchema>
export type VerifiedAgentPackageManifest = AgentPackageManifest & { readonly [verifiedPackageManifestBrand]: true }

function assertVerifiedAgentPackageManifest(manifest: AgentPackageManifest): asserts manifest is VerifiedAgentPackageManifest {
  if (!verifiedPackageManifests.has(manifest)) throw new Error('Package manifest must be built and verified against a real package file')
}

export const agentProductionExecutionSchema = z.object({
  mode: z.enum(['local', 'mixed']),
  primaryProvider: z.enum(['comfyui', 'openai-compat']),
  routes: z.array(z.object({
    assetId: nonEmptyString,
    assetHash: sha256Hex,
    providerId: z.enum(['comfyui', 'openai-compat']),
    attempts: z.array(z.enum(['comfyui', 'openai-compat'])).min(1),
    fallbackUsed: z.boolean(),
    cloudCalls: z.number().int().nonnegative(),
    model: nonEmptyString.optional(),
  }).strict()).min(1),
}).strict()

export type AgentProductionExecution = z.infer<typeof agentProductionExecutionSchema>

/** Binds every verified production asset to the provider attempts that produced its exact bytes. */
export function verifyAgentProductionExecution(execution: AgentProductionExecution, assets: readonly AgentAssetReference[]): AgentProductionExecution {
  const parsed = agentProductionExecutionSchema.parse(execution)
  if (parsed.mode === 'local' && parsed.primaryProvider !== 'comfyui') throw new Error('Local production must use ComfyUI as its primary provider')
  if (parsed.mode === 'mixed' && parsed.primaryProvider !== 'openai-compat') throw new Error('Mixed production must use the authorized cloud provider as its primary provider')
  if (parsed.routes.length !== assets.length) throw new Error('Production execution routes must cover every asset exactly once')
  const byId = new Map(assets.map((asset) => [asset.assetId, asset]))
  if (byId.size !== assets.length) throw new Error('Production asset IDs must be unique')
  for (const route of parsed.routes) {
    const asset = byId.get(route.assetId)
    if (!asset || asset.hash !== route.assetHash) throw new Error('Production execution route does not match the verified asset: ' + route.assetId)
    if (new Set(route.attempts).size !== route.attempts.length) throw new Error('Production execution attempts must be unique')
    if (route.attempts[0] !== parsed.primaryProvider || route.attempts.at(-1) !== route.providerId) throw new Error('Production execution route attempts do not match its providers')
    if (route.fallbackUsed !== (route.attempts.length > 1)) throw new Error('Production fallback evidence does not match its attempts')
    if ((route.providerId === 'openai-compat' || (parsed.mode === 'mixed' && route.attempts[0] === 'openai-compat')) && route.cloudCalls < 1) {
      throw new Error('Cloud production evidence requires a cloud call for every attempted cloud provider')
    }
    if (parsed.mode === 'local' && (route.providerId !== 'comfyui' || route.attempts.length !== 1 || route.cloudCalls !== 0)) throw new Error('Local production evidence must contain exactly one zero-cloud ComfyUI attempt')
  }
  return parsed
}

const agentProductionRunEvidenceSchema = z.object({
  taskId: nonEmptyString,
  productIds: z.array(nonEmptyString).min(1),
  directions: z.record(z.string(), nonEmptyString),
  sourceImages: z.array(agentSourceImageSchema).min(1),
  groups: z.array(productGroupSchema).min(1),
  productAnalyses: z.array(productFactsSchema).min(1),
  categoryProfile: categoryProfileSchema,
  assets: z.array(agentAssetReferenceSchema).min(1),
  execution: agentProductionExecutionSchema.optional(),
}).strict()

export const agentReviewStateSchema = z.object({
  status: z.enum(['not-started', 'passed', 'failed']),
  assetIds: z.array(nonEmptyString),
  reason: nonEmptyString.optional(),
}).strict()

export const agentTransitionSchema = z.object({
  from: agentTaskPhaseSchema,
  to: agentTaskPhaseSchema,
  event: nonEmptyString,
  at: nonEmptyString,
  resumePhase: agentResumePhaseSchema.optional(),
}).strict()

const directionCandidateSchema = z.object({
  id: nonEmptyString,
  directionId: nonEmptyString,
  name: nonEmptyString,
  status: z.literal('candidate'),
  rationale: z.string(),
  palette: z.array(z.string()),
  typography: z.string(),
  composition: z.string(),
  lighting: z.string(),
  backgroundGuidance: z.string(),
  categoryVocabularyReferences: z.array(z.string()),
  factKeys: z.array(z.string()),
  uncertaintyFlags: z.array(z.string()),
  requiresUserSelection: z.literal(true),
  localOnly: z.literal(true),
  imageGeneration: z.literal('not-performed'),
  positiveHint: z.string().optional(),
  negativeHint: z.string().optional(),
}).passthrough()

function totalScore(scores: DirectionScores): number {
  return scores.productFidelity + scores.brandFit + scores.platformReadability + scores.composition + scores.differentiation
}

function isPassingSample(scores: DirectionScores): boolean {
  return scores.productFidelity >= AGENT_DIRECTION_MIN_FIDELITY
    && Object.values(scores).every((score) => score >= AGENT_DIRECTION_MIN_SCORE)
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  const sortedRight = [...right].sort()
  return [...left].sort().every((value, index) => value === sortedRight[index])
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function agentTaskStateSignaturePayload(state: unknown): unknown {
  const { stateSignature: _stateSignature, ...payload } = state as Record<string, unknown>
  return payload
}

function signAgentTaskState(state: unknown, key: Uint8Array | string): string {
  return signCanonicalPayload(agentTaskStateSignaturePayload(state), key)
}

function verifyAgentTaskStateSignature(state: unknown, signature: string, key: Uint8Array | string): boolean {
  return verifyCanonicalPayloadSignature(agentTaskStateSignaturePayload(state), signature, key)
}

function allowedTransition(from: string, to: string, event: string, resumePhase?: string): boolean {
  if (event === 'schema-migrated-v6-to-v8') return from === to && (['intake', 'analysis'].includes(from) || (from === 'awaiting-user' && resumePhase === 'analysis'))
  if (event === 'schema-migrated-v7-to-v8') return from === to && (['intake', 'analysis', 'direction-sampling'].includes(from) || (from === 'awaiting-user' && ['intake', 'analysis', 'direction-sampling'].includes(resumePhase ?? '')))
  if (event === 'failed') return to === 'failed' && from !== 'completed' && from !== 'failed'
  if (event === 'products-grouped') return from === 'intake' && to === 'analysis'
  if (event === 'analysis-completed') return from === 'analysis' && to === 'direction-sampling'
  if (event === 'direction-samples-reviewed') return from === 'direction-sampling' && ['direction-sampling', 'direction-selection'].includes(to)
  if (event === 'direction-overridden') return ['direction-sampling', 'direction-selection'].includes(from) && ['direction-sampling', 'direction-selection'].includes(to)
  if (event === 'delivery-planned') return from === 'direction-selection' && to === 'direction-selection'
  if (event === 'answers-requested') return ['analysis', 'direction-sampling', 'direction-selection', 'review'].includes(from) && to === 'awaiting-user'
  if (event === 'answers-submitted') return from === 'awaiting-user' && Boolean(resumePhase) && resumePhase !== 'awaiting-user' && to === resumePhase
  if (event === 'production-started') return from === 'direction-selection' && to === 'production'
  if (event === 'production-completed') return from === 'production' && to === 'review'
  if (event === 'review-completed') return from === 'review' && ['packaging', 'failed'].includes(to)
  if (event === 'package-created') return from === 'packaging' && to === 'completed'
  return false
}

export const agentTaskStateSchema = z.object({
  schemaVersion: z.literal(AGENT_TASK_SCHEMA_VERSION),
  revision: nonNegativeInt,
  previousStateHash: sha256Hex.nullable(),
  taskId: nonEmptyString,
  phase: agentTaskPhaseSchema,
  sourceImages: z.array(agentSourceImageSchema).min(1),
  groups: z.array(productGroupSchema),
  analyzedProductIds: z.array(nonEmptyString),
  productAnalyses: z.array(productFactsSchema),
  categoryProfile: categoryProfileSchema.optional(),
  directionCandidates: z.record(z.string(), z.array(directionCandidateSchema)),
  directionReviews: z.record(z.string(), z.array(directionSampleReviewSchema)),
  directionSampleEvidence: z.record(z.string(), agentDirectionSampleEvidenceSchema),
  selectedDirections: z.record(z.string(), directionDecisionSchema),
  blockingQuestions: z.array(blockingQuestionSchema),
  answers: z.record(z.string(), nonEmptyString),
  resumePhase: agentResumePhaseSchema.optional(),
  assets: z.array(agentAssetReferenceSchema),
  delivery: agentDeliveryContractSchema.optional(),
  productionRun: agentProductionRunEvidenceSchema.optional(),
  stateSignature: sha256Hex.optional(),
  review: agentReviewStateSchema,
  packagePath: nonEmptyString.optional(),
  packageManifest: agentPackageManifestSchema.optional(),
  failure: z.object({ code: nonEmptyString, message: nonEmptyString }).strict().optional(),
  createdAt: nonEmptyString,
  updatedAt: nonEmptyString,
  transitions: z.array(agentTransitionSchema),
}).strict().superRefine((state, context) => {
  if (state.revision !== state.transitions.length) {
    context.addIssue({ code: 'custom', path: ['revision'], message: 'State revision must match the transition history length' })
  }
  if (state.revision === 0 && state.previousStateHash !== null) {
    context.addIssue({ code: 'custom', path: ['previousStateHash'], message: 'Initial agent task state cannot reference a previous state' })
  }
  if (state.revision > 0 && state.previousStateHash === null) {
    context.addIssue({ code: 'custom', path: ['previousStateHash'], message: 'Non-initial agent task state must reference the previous state hash' })
  }
  const sourceIds = state.sourceImages.map((image) => image.id)
  if (new Set(sourceIds).size !== sourceIds.length) {
    context.addIssue({ code: 'custom', path: ['sourceImages'], message: 'Source image IDs must be unique' })
  }
  const sourcePaths = state.sourceImages.map((image) => image.path)
  if (new Set(sourcePaths).size !== sourcePaths.length) {
    context.addIssue({ code: 'custom', path: ['sourceImages'], message: 'Source image paths must be unique' })
  }
  const groupIds = state.groups.map((group) => group.id)
  if (new Set(groupIds).size !== groupIds.length) {
    context.addIssue({ code: 'custom', path: ['groups'], message: 'Product group IDs must be unique' })
  }
  const productIds = state.groups.map((group) => group.productId)
  const effectivePhase = state.phase === 'awaiting-user' ? state.resumePhase ?? 'awaiting-user' : state.phase
  if (new Set(productIds).size !== productIds.length) {
    context.addIssue({ code: 'custom', path: ['groups'], message: 'Product IDs must be unique' })
  }
  if (state.groups.length > 0) {
    const assigned = state.groups.flatMap((group) => group.sourceImageIds)
    if (assigned.length !== sourceIds.length || new Set(assigned).size !== assigned.length || assigned.some((id) => !sourceIds.includes(id))) {
      context.addIssue({ code: 'custom', path: ['groups'], message: 'Product groups must partition every source image exactly once' })
    }
    for (const [index, group] of state.groups.entries()) {
      if (!group.sourceImageIds.includes(group.primaryImageId)) {
        context.addIssue({ code: 'custom', path: ['groups', index, 'primaryImageId'], message: 'Primary image must belong to its product group' })
      }
    }
  } else if (state.phase !== 'intake' && state.phase !== 'failed') {
    context.addIssue({ code: 'custom', path: ['groups'], message: 'Product groups are required after intake' })
  }
  if (new Set(state.analyzedProductIds).size !== state.analyzedProductIds.length) {
    context.addIssue({ code: 'custom', path: ['analyzedProductIds'], message: 'Analyzed product IDs must be unique' })
  }
  const requiresProductAnalyses = ['direction-sampling', 'direction-selection', 'production', 'review', 'packaging', 'completed'].includes(effectivePhase)
  if (requiresProductAnalyses) {
    if (!sameStringSet(state.analyzedProductIds, productIds)) {
      context.addIssue({ code: 'custom', path: ['analyzedProductIds'], message: 'Analysis must cover every product group exactly once' })
    }
    if (!state.categoryProfile) context.addIssue({ code: 'custom', path: ['categoryProfile'], message: 'Analyzed agent tasks require a bound category profile' })
    if (!sameStringSet(state.productAnalyses.map((analysis) => analysis.productId), productIds)) {
      context.addIssue({ code: 'custom', path: ['productAnalyses'], message: 'Product analyses must cover every product group exactly once' })
    }
  } else if (state.phase !== 'failed' && (state.productAnalyses.length > 0 || state.categoryProfile)) {
    context.addIssue({ code: 'custom', path: ['productAnalyses'], message: 'Product analyses are only allowed after analysis completes' })
  }
  if (state.categoryProfile || state.productAnalyses.length > 0) {
    if (!state.categoryProfile) {
      context.addIssue({ code: 'custom', path: ['categoryProfile'], message: 'Product analyses require a bound category profile' })
    } else {
      try {
        const normalized = normalizeAgentProductAnalyses(state.groups, state.sourceImages, state.categoryProfile, state.productAnalyses)
        if (canonicalJson(normalized.productAnalyses) !== canonicalJson(state.productAnalyses)) {
          context.addIssue({ code: 'custom', path: ['productAnalyses'], message: 'Product analyses must be normalized against their product groups' })
        }
      } catch (error) {
        context.addIssue({ code: 'custom', path: ['productAnalyses'], message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  if (effectivePhase === 'direction-selection' && productIds.some((productId) => !state.selectedDirections[productId])) {
    context.addIssue({ code: 'custom', path: ['selectedDirections'], message: 'Every product group requires a direction decision before direction selection completes' })
  }
  for (const productId of Object.keys(state.directionCandidates)) {
    if (!productIds.includes(productId)) context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Direction candidates reference an unknown product group' })
  }
  for (const productId of Object.keys(state.directionReviews)) {
    if (!productIds.includes(productId)) context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Direction review references an unknown product group' })
  }
  for (const productId of Object.keys(state.selectedDirections)) {
    if (!productIds.includes(productId)) context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Direction decision references an unknown product group' })
  }
  for (const productId of Object.keys(state.directionSampleEvidence)) {
    if (!productIds.includes(productId)) context.addIssue({ code: 'custom', path: ['directionSampleEvidence', productId], message: 'Direction sample evidence references an unknown product group' })
  }
  for (const [productId, candidates] of Object.entries(state.directionCandidates)) {
    if (candidates.length !== AGENT_DIRECTION_SAMPLE_COUNT || new Set(candidates.map((candidate) => candidate.id)).size !== AGENT_DIRECTION_SAMPLE_COUNT) {
      context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Exactly three unique direction candidates are required' })
    }
    const analysis = state.productAnalyses.find((item) => item.productId === productId)
    if (!state.categoryProfile || !analysis) {
      context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Direction candidates require bound product analysis and category profile' })
    } else {
      try {
        const expected = buildDirectionCandidates(analysis, state.categoryProfile).candidates
        if (canonicalJson(candidates) !== canonicalJson(expected)) {
          context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Direction candidates must match the bound product analysis and category profile' })
        }
      } catch (error) {
        context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  for (const [productId, reviews] of Object.entries(state.directionReviews)) {
    if (reviews.length !== AGENT_DIRECTION_SAMPLE_COUNT || new Set(reviews.map((review) => review.candidateId)).size !== AGENT_DIRECTION_SAMPLE_COUNT) {
      context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Exactly three unique direction sample reviews are required' })
    }
    const candidates = state.directionCandidates[productId] ?? []
    if (!sameStringSet(candidates.map((candidate) => candidate.id), reviews.map((review) => review.candidateId))) {
      context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Direction reviews must cover exactly the declared candidate IDs' })
    }
    if (new Set(reviews.map((review) => review.imagePath)).size !== AGENT_DIRECTION_SAMPLE_COUNT || new Set(reviews.map((review) => review.imageHash)).size !== AGENT_DIRECTION_SAMPLE_COUNT) {
      context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Direction samples must reference three distinct real images' })
    }
    if (new Set(reviews.map((review) => review.sampleSetId)).size !== 1) {
      context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Direction samples must belong to one sample set' })
    }
  }
  for (const [productId, reviews] of Object.entries(state.directionReviews)) {
    const evidence = state.directionSampleEvidence[productId]
    const candidates = state.directionCandidates[productId] ?? []
    const group = state.groups.find((item) => item.productId === productId)
    const analysis = state.productAnalyses.find((item) => item.productId === productId)
    if (!evidence || !group || !analysis || !state.categoryProfile) {
      context.addIssue({ code: 'custom', path: ['directionSampleEvidence', productId], message: 'Direction reviews require trusted provider evidence' })
      continue
    }
    const sourceImages = group.sourceImageIds.map((id) => state.sourceImages.find((image) => image.id === id))
    if (evidence.taskId !== state.taskId || evidence.productId !== productId
      || evidence.sampleSetId !== reviews[0]?.sampleSetId
      || stableJson(evidence.sourceImageIds) !== stableJson(group.sourceImageIds)
      || evidence.analysisHash !== sha256(stableJson(analysis))
      || evidence.categoryProfileHash !== sha256(stableJson(state.categoryProfile))
      || evidence.candidatesHash !== sha256(stableJson(candidates))
      || sourceImages.some((image) => !image || evidence.sourceImageHashes[image.id] !== image.hash)
      || stableJson(evidence.executions.map((item) => item.candidateId)) !== stableJson(reviews.map((item) => item.candidateId))
      || evidence.executions.some((execution) => reviews.find((review) => review.candidateId === execution.candidateId)?.imageHash !== execution.outputHash)) {
      context.addIssue({ code: 'custom', path: ['directionSampleEvidence', productId], message: 'Direction sample evidence must match the task, analysis, profile, sources, candidates and reviews' })
    }
  }
  for (const [productId, decision] of Object.entries(state.selectedDirections)) {
    const candidates = state.directionCandidates[productId] ?? []
    const reviews = state.directionReviews[productId] ?? []
    if (decision.ranking.length !== AGENT_DIRECTION_SAMPLE_COUNT || !sameStringSet(decision.ranking.map((item) => item.candidateId), reviews.map((review) => review.candidateId))) {
      context.addIssue({ code: 'custom', path: ['selectedDirections', productId, 'ranking'], message: 'Direction decision ranking must cover exactly the reviewed candidates' })
    }
    for (const item of decision.ranking) {
      const review = reviews.find((candidateReview) => candidateReview.candidateId === item.candidateId)
      if (!review || item.totalScore !== totalScore(review.scores) || item.passed !== isPassingSample(review.scores)) {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId, 'ranking'], message: 'Direction decision ranking must match the verified sample reviews' })
      }
    }
    if (decision.status === 'selected') {
      const review = reviews.find((item) => item.candidateId === decision.candidateId)
      if (!decision.candidateId || !decision.selectionMethod || !decision.scores || decision.totalScore === undefined || !candidates.some((candidate) => candidate.id === decision.candidateId) || !review) {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Selected direction must reference a reviewed candidate with complete decision evidence' })
      } else if (!isPassingSample(review.scores)) {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Selected direction sample must pass fidelity and score thresholds' })
      } else if (decision.totalScore !== totalScore(review.scores) || (Object.keys(review.scores) as Array<keyof DirectionScores>).some((key) => decision.scores?.[key] !== review.scores[key])) {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Selected direction scores must match the verified sample review' })
      } else if (decision.selectionMethod === 'automatic-five-dimension-score') {
        const expectedWinner = reviews.map((item) => ({ candidateId: item.candidateId, totalScore: totalScore(item.scores), passed: isPassingSample(item.scores) }))
          .filter((item) => item.passed)
          .sort((a, b) => b.totalScore - a.totalScore || compareCodeUnits(a.candidateId, b.candidateId))[0]
        if (!expectedWinner || decision.candidateId !== expectedWinner.candidateId) {
          context.addIssue({ code: 'custom', path: ['selectedDirections', productId, 'candidateId'], message: 'Automatic direction selection must choose the highest-scoring passing sample' })
        }
      }
    }
  }
  for (const [index, asset] of state.assets.entries()) {
    if (!productIds.includes(asset.productId)) context.addIssue({ code: 'custom', path: ['assets', index, 'productId'], message: 'Asset references an unknown product group' })
  }
  const assetIds = state.assets.map((asset) => asset.assetId)
  if (['review', 'packaging', 'completed'].includes(effectivePhase) && !state.productionRun) {
    context.addIssue({ code: 'custom', path: ['productionRun'], message: 'Post-production state requires production run evidence' })
  }
  if (state.productionRun) {
    const run = state.productionRun
    if (!['review', 'packaging', 'completed', 'failed'].includes(effectivePhase) && state.phase !== 'failed') {
      context.addIssue({ code: 'custom', path: ['productionRun'], message: 'Production run evidence is only allowed after production completes' })
    }
    if (run.taskId !== state.taskId) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'taskId'], message: 'Production run evidence must belong to the current task' })
    }
    if (JSON.stringify(run.sourceImages) !== JSON.stringify(state.sourceImages)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'sourceImages'], message: 'Production run evidence source images must match the current task' })
    }
    if (JSON.stringify(run.groups) !== JSON.stringify(state.groups)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'groups'], message: 'Production run evidence groups must match the current task' })
    }
    if (canonicalJson(run.productAnalyses) !== canonicalJson(state.productAnalyses)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'productAnalyses'], message: 'Production run evidence product analyses must match the current task' })
    }
    if (canonicalJson(run.categoryProfile) !== canonicalJson(state.categoryProfile)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'categoryProfile'], message: 'Production run evidence category profile must match the current task' })
    }
    if (!sameStringSet(run.productIds, productIds)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'productIds'], message: 'Production run evidence must cover exactly the current product groups' })
    }
    if (!sameStringSet(Object.keys(run.directions), productIds)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'directions'], message: 'Production run evidence must cover exactly the current product groups' })
    }
    for (const productId of productIds) {
      if (run.directions[productId] !== state.selectedDirections[productId]?.candidateId) {
        context.addIssue({ code: 'custom', path: ['productionRun', 'directions', productId], message: 'Production run evidence direction does not match the selected direction' })
      }
    }
    if (JSON.stringify(run.assets) !== JSON.stringify(state.assets)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'assets'], message: 'Production run evidence assets must match the produced assets exactly' })
    }
  }
  if (new Set(assetIds).size !== assetIds.length) context.addIssue({ code: 'custom', path: ['assets'], message: 'Asset IDs must be unique' })
  if (new Set(state.review.assetIds).size !== state.review.assetIds.length || state.review.assetIds.some((id) => !assetIds.includes(id))) {
    context.addIssue({ code: 'custom', path: ['review', 'assetIds'], message: 'Review asset IDs must be unique produced assets' })
  }
  if ((state.assets.length > 0 || state.review.status !== 'not-started') && !sameStringSet(state.review.assetIds, assetIds)) {
    context.addIssue({ code: 'custom', path: ['review', 'assetIds'], message: 'Review must cover every produced asset exactly once' })
  }
  if (['review', 'packaging', 'completed'].includes(effectivePhase)) {
    for (const productId of productIds) {
      if (!state.assets.some((asset) => asset.productId === productId)) {
        context.addIssue({ code: 'custom', path: ['assets'], message: 'Every product group requires at least one produced asset before review' })
      }
    }
  }
  if (['packaging', 'completed'].includes(effectivePhase) && state.review.status !== 'passed') {
    context.addIssue({ code: 'custom', path: ['review'], message: 'Packaging requires a passed review record' })
  }
  if (state.phase === 'awaiting-user') {
    if (state.blockingQuestions.length === 0 || !state.resumePhase) {
      context.addIssue({ code: 'custom', path: ['blockingQuestions'], message: 'Awaiting-user state requires blocking questions and a resume phase' })
    }
  } else if (state.blockingQuestions.length > 0) {
    context.addIssue({ code: 'custom', path: ['blockingQuestions'], message: 'Blocking questions are only allowed while awaiting user answers' })
  }
  if (state.phase === 'completed' && !state.packagePath) {
    context.addIssue({ code: 'custom', path: ['packagePath'], message: 'Completed state requires a package path' })
  }
  if (state.packageManifest && state.phase !== 'completed') {
    context.addIssue({ code: 'custom', path: ['packageManifest'], message: 'Package manifest is only allowed in completed state' })
  }
  if (state.phase === 'completed') {
    if (!state.packageManifest) {
      context.addIssue({ code: 'custom', path: ['packageManifest'], message: 'Completed state requires a verified package manifest' })
    } else {
      if (state.packageManifest.taskId !== state.taskId) context.addIssue({ code: 'custom', path: ['packageManifest', 'taskId'], message: 'Package manifest must belong to the current task' })
      if (state.packageManifest.packagePath !== state.packagePath) context.addIssue({ code: 'custom', path: ['packageManifest', 'packagePath'], message: 'Package manifest path must match the completed package path' })
      if (!sameStringSet(state.packageManifest.productIds, productIds)) context.addIssue({ code: 'custom', path: ['packageManifest', 'productIds'], message: 'Package manifest must cover exactly the current product groups' })
      if (JSON.stringify(state.packageManifest.assets) !== JSON.stringify(state.assets)) context.addIssue({ code: 'custom', path: ['packageManifest', 'assets'], message: 'Package manifest assets must match the produced assets exactly' })
      if (state.packageManifest.reviewStatus !== state.review.status) context.addIssue({ code: 'custom', path: ['packageManifest', 'reviewStatus'], message: 'Package manifest review status must match the current review' })
    }
  }
  if (state.phase === 'failed' && !state.failure) {
    context.addIssue({ code: 'custom', path: ['failure'], message: 'Failed state requires failure details' })
  }
  if (['production', 'review', 'packaging', 'completed'].includes(effectivePhase)) {
    for (const productId of productIds) {
      if (state.selectedDirections[productId]?.status !== 'selected') {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Every product group requires a selected direction before production' })
      }
    }
  }
  if (state.transitions.length === 0) {
    if (state.phase !== 'intake') context.addIssue({ code: 'custom', path: ['transitions'], message: 'Non-intake state requires transition history' })
  } else {
    if (state.transitions[0]?.from !== 'intake') context.addIssue({ code: 'custom', path: ['transitions'], message: 'Transition history must start at intake' })
    for (const [index, transition] of state.transitions.entries()) {
      if (index > 0 && transition.from !== state.transitions[index - 1]?.to) {
        context.addIssue({ code: 'custom', path: ['transitions', index], message: 'Transition history must be continuous' })
      }
      if (!allowedTransition(transition.from, transition.to, transition.event, transition.resumePhase)) {
        context.addIssue({ code: 'custom', path: ['transitions', index], message: 'Transition history contains an invalid phase edge' })
      }
    }
    if (state.transitions[state.transitions.length - 1]?.to !== state.phase) {
      context.addIssue({ code: 'custom', path: ['transitions'], message: 'Current phase must match the last transition' })
    }
  }
})

export type AgentWorkPhase = z.infer<typeof agentWorkPhaseSchema>
export type AgentResumePhase = z.infer<typeof agentResumePhaseSchema>
export type AgentTaskPhase = z.infer<typeof agentTaskPhaseSchema>
export type AgentSourceImage = z.infer<typeof agentSourceImageSchema>
export type VerifiedAgentSourceImages = readonly AgentSourceImage[] & { readonly [verifiedSourceImagesBrand]: true }
export type ProductGroup = z.infer<typeof productGroupSchema>
export type BlockingQuestion = z.infer<typeof blockingQuestionSchema>
export type DirectionScores = z.infer<typeof directionScoresSchema>
export type DirectionSampleReview = z.infer<typeof directionSampleReviewSchema>
export type DirectionDecision = z.infer<typeof directionDecisionSchema>
export type AgentAssetReference = z.infer<typeof agentAssetReferenceSchema>
export type AgentReviewState = z.infer<typeof agentReviewStateSchema>
export type AgentTransition = z.infer<typeof agentTransitionSchema>
export type AgentTaskState = z.infer<typeof agentTaskStateSchema> & { readonly [taskStateBrand]: true }
export type VerifiedDirectionSampleReviews = readonly DirectionSampleReview[] & { readonly [verifiedReviewsBrand]: true }
export type VerifiedAgentAssetReferences = readonly AgentAssetReference[] & { readonly [verifiedAssetsBrand]: true }
export type VerifiedAgentProductionRun = Readonly<{
  taskId: string
  productIds: readonly string[]
  directions: Readonly<Record<string, string>>
  sourceImages: VerifiedAgentSourceImages
  groups: readonly ProductGroup[]
  productAnalyses: readonly ProductFacts[]
  categoryProfile: CategoryProfile
  assets: VerifiedAgentAssetReferences
  execution?: AgentProductionExecution
  [verifiedProductionRunBrand]: true
}>

export interface AgentProductionContext {
  readonly taskId: string
  readonly sourceImages: VerifiedAgentSourceImages
  readonly groups: readonly ProductGroup[]
  readonly productAnalyses: readonly ProductFacts[]
  readonly categoryProfile: CategoryProfile
  readonly selectedDirections: Readonly<Record<string, DirectionDecision>>
  readonly delivery?: AgentDeliveryContract | undefined
}

export interface AgentProductionOutput {
  readonly assets: readonly AgentAssetReference[]
  readonly execution?: AgentProductionExecution | undefined
}

export type AgentAssetProducer = (context: AgentProductionContext) => Promise<AgentAssetReference[] | AgentProductionOutput> | AgentAssetReference[] | AgentProductionOutput

export interface CreateAgentTaskInput {
  taskId?: string | undefined
  sourceImages: AgentSourceImage[]
  now?: string | undefined
  storageKey?: Uint8Array | string | undefined
}

export interface CreateAgentTaskFromVerifiedSourceImagesInput {
  taskId?: string | undefined
  sourceImages: VerifiedAgentSourceImages
  now?: string | undefined
  storageKey?: Uint8Array | string | undefined
}

export interface IntakeVerifiedSourceImagesOptions {
  readonly allowedSourceRoots?: readonly string[] | undefined
}

export interface TransitionAgentTaskOptions {
  readonly storageKey?: Uint8Array | string | undefined
}

export interface RestoreAgentTaskStateOptions {
  readonly storageKey: Uint8Array | string
  readonly minimumRevision: number
}

export interface MigrateAgentTaskStateFromV6Options {
  readonly storageKey: Uint8Array | string
  readonly baseStateHash: string
  readonly now?: string | undefined
}

export interface MigrateAgentTaskStateFromV7Options {
  readonly storageKey: Uint8Array | string
  readonly baseStateHash: string
  readonly now?: string | undefined
}

export function assertTrustedAgentTaskState(state: unknown): asserts state is AgentTaskState {
  if (typeof state !== 'object' || state === null || !trustedTaskStates.has(state)) {
    throw new Error('Agent task state must be created or restored through the trusted API')
  }
}

function assertTrustedTaskState(state: unknown): asserts state is AgentTaskState {
  if (typeof state !== 'object' || state === null || !trustedTaskStates.has(state)) {
    throw new Error('Agent task state must be created or restored through the trusted API')
  }
}

function parseTrustedTaskState(state: unknown): AgentTaskState {
  assertTrustedTaskState(state)
  const parsed = agentTaskStateSchema.parse(state) as AgentTaskState
  verifiedSourceImages.add(parsed.sourceImages)
  return parsed
}

function assertVerifiedDirectionSampleReviews(reviews: unknown): asserts reviews is VerifiedDirectionSampleReviews {
  if (!Array.isArray(reviews) || !verifiedSampleReviews.has(reviews)) {
    throw new Error('Direction samples must be verified against real image files before selection')
  }
}

function assertVerifiedAgentAssetReferences(assets: unknown): asserts assets is VerifiedAgentAssetReferences {
  if (!Array.isArray(assets) || !verifiedAssetReferences.has(assets)) {
    throw new Error('Assets must be verified against real image files before production can complete')
  }
}

function assertVerifiedAgentProductionRun(run: unknown): asserts run is VerifiedAgentProductionRun {
  if (typeof run !== 'object' || run === null || !verifiedProductionRuns.has(run)) {
    throw new Error('Production must complete through a verified agent production run')
  }
}

function assertVerifiedAgentSourceImages(images: unknown): asserts images is VerifiedAgentSourceImages {
  if (!Array.isArray(images) || !verifiedSourceImages.has(images)) {
    throw new Error('Source images must be verified against real image files before task creation')
  }
}

export async function verifySourceImages(sourceImages: AgentSourceImage[]): Promise<VerifiedAgentSourceImages> {
  const parsed = sourceImages.map((image) => agentSourceImageSchema.parse(image))
  if (parsed.length === 0) throw new Error('Agent task requires at least one source image')
  if (new Set(parsed.map((image) => image.id)).size !== parsed.length) throw new Error('Source image IDs must be unique')
  if (new Set(parsed.map((image) => image.path)).size !== parsed.length) throw new Error('Source image paths must be unique')
  await Promise.all(parsed.map(async (image) => {
    const bytes = await readFile(image.path)
    if (sha256(bytes) !== image.hash) throw new Error('Source image hash does not match file: ' + image.path)
    const metadata = await sharp(bytes).metadata()
    if (metadata.width !== image.width || metadata.height !== image.height) throw new Error('Source image dimensions do not match file: ' + image.path)
  }))
  const verified = deepFreeze([...parsed]) as unknown as VerifiedAgentSourceImages
  verifiedSourceImages.add(verified)
  return verified
}

export interface AgentSourceImageInput {
  readonly id: string
  readonly path: string
}

const agentSourceImageInputSchema = z.object({
  id: z.string().trim().min(1),
  path: z.string().min(1).refine((value) => value.trim().length > 0, 'Path must not be blank'),
}).strict()

function assertPathWithinRoots(path: string, roots: readonly string[]): void {
  const allowed = roots.some((root) => {
    const rel = relative(root, path)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
  })
  if (!allowed) throw new Error('Source image path is outside the allowed source roots: ' + path)
}

/** Reads and brands source images in one root-bounded flow, binding canonical paths to the bytes read. */
export async function intakeVerifiedSourceImages(
  sourceImages: readonly AgentSourceImageInput[],
  options: IntakeVerifiedSourceImagesOptions = {},
): Promise<VerifiedAgentSourceImages> {
  const parsed = z.array(agentSourceImageInputSchema).min(1).parse(sourceImages)
  if (new Set(parsed.map((image) => image.id)).size !== parsed.length) throw new Error('Source image IDs must be unique')
  const roots = options.allowedSourceRoots === undefined
    ? undefined
    : await Promise.all(options.allowedSourceRoots.map((root) => realpath(root)))
  const canonicalPaths = new Set<string>()
  const verified: AgentSourceImage[] = []
  for (const image of parsed) {
    const canonicalPath = await realpath(image.path)
    if (roots !== undefined) assertPathWithinRoots(canonicalPath, roots)
    if (canonicalPaths.has(canonicalPath)) throw new Error('Source image paths must be unique')
    canonicalPaths.add(canonicalPath)
    const handle = await open(canonicalPath, 'r')
    let bytes: Buffer
    try {
      bytes = await handle.readFile()
    } finally {
      await handle.close()
    }
    const canonicalAfterRead = await realpath(image.path)
    const canonicalTargetAfterRead = await realpath(canonicalPath)
    if (canonicalAfterRead !== canonicalPath || canonicalTargetAfterRead !== canonicalPath) {
      throw new Error('Source image path changed while it was being read: ' + image.path)
    }
    if (roots !== undefined) assertPathWithinRoots(canonicalAfterRead, roots)
    const metadata = await sharp(bytes).metadata()
    if (!metadata.width || !metadata.height) throw new Error('Source image dimensions could not be read: ' + canonicalPath)
    verified.push({
      id: image.id,
      path: canonicalPath,
      hash: sha256(bytes),
      width: metadata.width,
      height: metadata.height,
    })
  }
  const branded = deepFreeze(verified) as unknown as VerifiedAgentSourceImages
  verifiedSourceImages.add(branded)
  return branded
}

export async function createAgentTaskState(input: CreateAgentTaskInput): Promise<AgentTaskState> {
  const sourceImages = await verifySourceImages(input.sourceImages)
  return createAgentTaskStateFromVerifiedSourceImages({ ...input, sourceImages })
}

export function createAgentTaskStateFromVerifiedSourceImages(
  input: CreateAgentTaskFromVerifiedSourceImagesInput,
): AgentTaskState {
  assertVerifiedAgentSourceImages(input.sourceImages)
  const sourceImages = input.sourceImages
  const taskId = createAgentTaskId(sourceImages)
  if (input.taskId !== undefined && input.taskId !== taskId) throw new Error('Task ID does not match the verified source image identity')
  const createdAt = input.now ?? new Date().toISOString()
  const state = agentTaskStateSchema.parse({
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    revision: 0,
    previousStateHash: null,
    taskId,
    phase: 'intake',
    sourceImages,
    groups: [],
    analyzedProductIds: [],
    productAnalyses: [],
    directionCandidates: {},
    directionReviews: {},
    directionSampleEvidence: {},
    selectedDirections: {},
    blockingQuestions: [],
    answers: {},
    assets: [],
    review: { status: 'not-started', assetIds: [] },
    createdAt,
    updatedAt: createdAt,
    transitions: [],
  })
  const trusted = input.storageKey
    ? deepFreeze(agentTaskStateSchema.parse({ ...state, stateSignature: signAgentTaskState(state, input.storageKey) })) as AgentTaskState
    : deepFreeze(state) as AgentTaskState
  verifiedSourceImages.add(trusted.sourceImages)
  trustedTaskStates.add(trusted)
  return trusted
}

export async function verifyDirectionSampleReviews(
  reviews: readonly DirectionSampleReview[],
  options: { expectedSampleSetId?: string | undefined; sourceImage?: AgentSourceImage | undefined; candidates?: readonly DirectionCandidate[] | undefined } = {},
): Promise<VerifiedDirectionSampleReviews> {
  const parsed = reviews.map((review) => directionSampleReviewSchema.parse(review))
  if (!options.sourceImage || !options.candidates) {
    throw new Error('Deterministic direction sample scores require source image and candidate binding')
  }
  if (parsed.length !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Exactly three real direction samples are required')
  if (new Set(parsed.map((review) => review.candidateId)).size !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction sample candidate IDs must be unique')
  if (new Set(parsed.map((review) => review.imagePath)).size !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction samples must reference three distinct real image paths')
  if (new Set(parsed.map((review) => review.imageHash)).size !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction samples must reference three distinct image hashes')
  if (new Set(parsed.map((review) => review.sampleSetId)).size !== 1) throw new Error('Direction samples must belong to one sample set')
  if (options.expectedSampleSetId && parsed[0]!.sampleSetId !== options.expectedSampleSetId) throw new Error('Direction sample set does not match the expected sample set')
  const pixelHashes = await Promise.all(parsed.map(async (review) => {
    const bytes = await readFile(review.imagePath)
    if (sha256(bytes) !== review.imageHash) throw new Error('Direction sample hash does not match file: ' + review.imagePath)
    const metadata = await sharp(bytes).metadata()
    if (metadata.width !== review.width || metadata.height !== review.height) throw new Error('Direction sample dimensions do not match file: ' + review.imagePath)
    {
      const candidate = options.candidates!.find((item) => item.id === review.candidateId)
      if (!candidate) throw new Error('Scored direction sample references an unknown candidate: ' + review.candidateId)
      await verifyAgentDirectionSampleScorerMetadata({ scores: review.scores, issues: review.issues, scorer: review.scorer }, {
        candidate,
        sourceImage: options.sourceImage!,
        imagePath: review.imagePath,
        imageHash: review.imageHash,
        width: review.width,
        height: review.height,
      })
    }
    return computeAgentDirectionSamplePixelHash(bytes, review.width, review.height)
  }))
  if (new Set(pixelHashes).size !== pixelHashes.length) {
    throw new Error('Direction samples must reference three distinct decoded pixel images')
  }
  const verified = deepFreeze([...parsed]) as unknown as VerifiedDirectionSampleReviews
  verifiedSampleReviews.add(verified)
  verifiedSampleReviewBindings.set(verified, {
    ...(options.sourceImage ? { sourceImageHash: options.sourceImage.hash } : {}),
    candidateIds: parsed.map((review) => review.candidateId),
  })
  return verified
}

export async function verifyAgentAssetReferences(assets: readonly AgentAssetReference[]): Promise<VerifiedAgentAssetReferences> {
  const wasVerified = verifiedAssetReferences.has(assets)
  const parsed = assets.map((asset) => agentAssetReferenceSchema.parse(asset))
  if (parsed.length === 0) throw new Error('At least one produced asset is required')
  if (new Set(parsed.map((asset) => asset.assetId)).size !== parsed.length) throw new Error('Asset IDs must be unique')
  if (new Set(parsed.map((asset) => asset.path)).size !== parsed.length) throw new Error('Asset paths must be unique')
  await Promise.all(parsed.map(async (asset) => {
    const bytes = await readFile(asset.path)
    if (sha256(bytes) !== asset.hash) throw new Error('Asset hash does not match file: ' + asset.path)
    const metadata = await sharp(bytes).metadata()
    if (metadata.width !== asset.width || metadata.height !== asset.height) throw new Error('Asset dimensions do not match file: ' + asset.path)
  }))
  if (wasVerified) return assets as unknown as VerifiedAgentAssetReferences
  const verified = deepFreeze([...parsed]) as unknown as VerifiedAgentAssetReferences
  verifiedAssetReferences.add(verified)
  return verified
}

/**
 * Trusted producer boundary for production evidence. The caller injects the real
 * local/ComfyUI/cloud producer; the state machine binds its verified outputs to
 * this task, its product groups and the selected directions before accepting them.
 */
export async function runAgentProduction(state: AgentTaskState, producer: AgentAssetProducer, execution?: AgentProductionExecution): Promise<VerifiedAgentProductionRun> {
  const current = parseTrustedTaskState(state)
  if (current.phase !== 'production') throw new Error('Production assets can only be produced during the production phase')
  if (current.groups.length === 0 || current.groups.some((group) => current.selectedDirections[group.productId]?.status !== 'selected')) throw new Error('Every product group requires a selected direction before production')
  const context: AgentProductionContext = deepFreeze({
    taskId: current.taskId,
    sourceImages: current.sourceImages as unknown as VerifiedAgentSourceImages,
    groups: current.groups,
    productAnalyses: current.productAnalyses,
    categoryProfile: current.categoryProfile!,
    selectedDirections: current.selectedDirections,
    ...(current.delivery ? { delivery: current.delivery } : {}),
  })
  const produced = await producer(context)
  const assets = await verifyAgentAssetReferences(Array.isArray(produced) ? produced : produced.assets)
  const productionExecution = Array.isArray(produced) ? execution : produced.execution ?? execution
  const verifiedExecution = productionExecution ? verifyAgentProductionExecution(productionExecution, assets) : undefined
  assertAgentAssetsMatchDelivery(current.delivery, assets)
  for (const group of current.groups) {
    if (!assets.some((asset) => asset.productId === group.productId)) throw new Error('Production did not produce an asset for product group: ' + group.productId)
  }
  const directions = Object.fromEntries(current.groups.map((group) => [group.productId, current.selectedDirections[group.productId]!.candidateId!]))
  const evidence = {
    taskId: current.taskId,
    productIds: current.groups.map((group) => group.productId),
    directions,
    sourceImages: current.sourceImages as unknown as VerifiedAgentSourceImages,
    groups: current.groups,
    productAnalyses: current.productAnalyses,
    categoryProfile: current.categoryProfile!,
    assets,
    ...(verifiedExecution ? { execution: verifiedExecution } : {}),
  }
  const run = deepFreeze(evidence) as unknown as VerifiedAgentProductionRun
  verifiedProductionRuns.add(run)
  return run
}

export type AutomaticDirectionSelection =
  | { status: 'selected'; decision: DirectionDecision & { status: 'selected'; candidateId: string; totalScore: number; scores: DirectionScores } }
  | { status: 'blocked'; decision: DirectionDecision & { status: 'blocked' } }

/** Selects only from three verified real samples; missing or failed evidence blocks production. */
export function selectDirectionFromRealSamples(candidates: DirectionCandidate[], reviews: VerifiedDirectionSampleReviews): AutomaticDirectionSelection {
  assertVerifiedDirectionSampleReviews(reviews)
  if (candidates.length !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Exactly three complete direction candidates are required')
  const candidateIds = candidates.map((candidate) => candidate.id)
  if (new Set(candidateIds).size !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction candidate IDs must be unique')
  if (reviews.length !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Exactly three real direction samples are required')
  const reviewIds = reviews.map((review) => review.candidateId)
  if (new Set(reviewIds).size !== AGENT_DIRECTION_SAMPLE_COUNT || reviewIds.some((id) => !candidateIds.includes(id))) {
    throw new Error('Each complete direction candidate must have exactly one real sample review')
  }
  const ranked = reviews.map((review) => {
    const scores = directionScoresSchema.parse(review.scores)
    return { candidateId: review.candidateId, scores, totalScore: totalScore(scores), passed: isPassingSample(scores) }
  }).sort((a, b) => b.totalScore - a.totalScore || compareCodeUnits(a.candidateId, b.candidateId))
  const winner = ranked.find((item) => item.passed)
  const ranking = ranked.map(({ candidateId, totalScore: score, passed }) => ({ candidateId, totalScore: score, passed }))
  if (!winner) {
    return {
      status: 'blocked',
      decision: {
        status: 'blocked',
        reason: 'No direction sample passed the five-dimension threshold; production is blocked',
        ranking,
      },
    }
  }
  return {
    status: 'selected',
    decision: {
      status: 'selected',
      candidateId: winner.candidateId,
      selectionMethod: 'automatic-five-dimension-score',
      reason: 'Highest total score among samples that passed product-fidelity and all-dimension thresholds',
      totalScore: winner.totalScore,
      scores: winner.scores,
      ranking,
    },
  }
}

export type AgentTaskEvent =
  | { type: 'products-grouped'; groups: ProductGroup[] }
  | { type: 'analysis-completed'; categoryProfile: CategoryProfile; productAnalyses: ProductFacts[] }
  | { type: 'direction-samples-reviewed'; productId: string; candidates: DirectionCandidate[]; reviews: VerifiedDirectionSampleReviews; evidence: VerifiedAgentDirectionSampleEvidence }
  | { type: 'direction-overridden'; productId: string; candidateId: string; reason: string }
  | { type: 'delivery-planned'; delivery: AgentDeliveryContract }
  | { type: 'answers-requested'; questions: BlockingQuestion[]; resumePhase: AgentResumePhase }
  | { type: 'answers-submitted'; answers: Record<string, string> }
  | { type: 'production-started' }
  | { type: 'production-completed'; productionRun: VerifiedAgentProductionRun }
  | { type: 'review-completed'; status: 'passed' | 'failed' }
  | { type: 'package-created'; manifest: VerifiedAgentPackageManifest }
  | { type: 'failed'; code: string; message: string }

function assertTransitionAllowed(state: AgentTaskState, event: AgentTaskEvent): void {
  const terminal = state.phase === 'completed' || state.phase === 'failed'
  if (terminal) throw new Error('Cannot transition a terminal agent task')
  switch (event.type) {
    case 'products-grouped':
      if (state.phase !== 'intake') throw new Error('Products can only be grouped during intake')
      break
    case 'analysis-completed':
      if (state.phase !== 'analysis') throw new Error('Analysis can only complete after product grouping')
      break
    case 'direction-samples-reviewed':
      if (state.phase !== 'direction-sampling') throw new Error('Directions can only be selected after real sample generation')
      break
    case 'direction-overridden':
      if (!['direction-sampling', 'direction-selection'].includes(state.phase)) throw new Error('Directions can only be overridden after real sample generation')
      break
    case 'delivery-planned':
      if (state.phase !== 'direction-selection') throw new Error('Delivery can only be planned after direction selection')
      if (state.delivery) throw new Error('A signed delivery plan is immutable')
      if (state.productionRun) throw new Error('Delivery cannot be planned after production has started')
      break
    case 'answers-requested':
      if (state.phase === 'awaiting-user') throw new Error('Blocking questions must be aggregated into one user request')
      if (!['analysis', 'direction-sampling', 'direction-selection', 'review'].includes(state.phase)) throw new Error('Blocking questions are not allowed in the current phase')
      if (event.resumePhase !== state.phase) throw new Error('Resume phase must match the phase that requested answers')
      break
    case 'answers-submitted':
      if (state.phase !== 'awaiting-user') throw new Error('Answers can only be submitted while awaiting user input')
      break
    case 'production-started':
      if (state.phase !== 'direction-selection') throw new Error('Production can only start after direction selection')
      break
    case 'production-completed':
      if (state.phase !== 'production') throw new Error('Assets can only complete during production')
      break
    case 'review-completed':
      if (state.phase !== 'review') throw new Error('Review can only complete after production')
      break
    case 'package-created':
      if (state.phase !== 'packaging') throw new Error('Package can only be created after review passes')
      break
    case 'failed':
      break
  }
}

function canStartAgentProductionUnsafe(state: AgentTaskState): boolean {
  return state.phase === 'direction-selection'
    && state.groups.length > 0
    && state.groups.every((group) => {
      const decision = state.selectedDirections[group.productId]
      const review = state.directionReviews[group.productId]?.find((item) => item.candidateId === decision?.candidateId)
      return decision?.status === 'selected' && Boolean(review) && isPassingSample(review!.scores)
    })
}

export function transitionAgentTask(state: AgentTaskState, event: AgentTaskEvent, now = new Date().toISOString(), options: TransitionAgentTaskOptions = {}): AgentTaskState {
  const current = parseTrustedTaskState(state)
  if (['schema-migrated-v6-to-v7', 'schema-migrated-v6-to-v8', 'schema-migrated-v7-to-v8'].includes((event as { type: string }).type)) {
    throw new Error('Schema migration requires the explicit legacy migration API')
  }
  if (current.stateSignature && !options.storageKey) throw new Error('Transitioning a signed agent task state requires a storage key')
  if (current.stateSignature && options.storageKey && !verifyAgentTaskStateSignature(current, current.stateSignature, options.storageKey)) {
    throw new Error('Agent task state signature is invalid')
  }
  assertTransitionAllowed(current, event)
  const next: AgentTaskState = {
    ...current,
    revision: current.revision + 1,
    previousStateHash: sha256(JSON.stringify(current, null, 2) + '\n'),
    updatedAt: now,
    transitions: [...current.transitions],
  } as AgentTaskState
  switch (event.type) {
    case 'products-grouped': {
      if (event.groups.length === 0) throw new Error('At least one product group is required')
      next.phase = 'analysis'
      next.groups = event.groups.map((group) => productGroupSchema.parse(group))
      break
    }
    case 'analysis-completed': {
      const normalized = normalizeAgentProductAnalyses(next.groups, next.sourceImages, event.categoryProfile, event.productAnalyses)
      next.phase = 'direction-sampling'
      next.analyzedProductIds = normalized.productAnalyses.map((analysis) => analysis.productId)
      next.productAnalyses = normalized.productAnalyses
      next.categoryProfile = normalized.categoryProfile
      break
    }
    case 'direction-samples-reviewed': {
      if (!next.groups.some((group) => group.productId === event.productId)) throw new Error('Unknown product group: ' + event.productId)
      if (next.analyzedProductIds.length !== next.groups.length) throw new Error('All products must be analyzed before direction sampling')
      const candidates = event.candidates.map((candidate) => directionCandidateSchema.parse(candidate) as DirectionCandidate)
      const reviews = event.reviews.map((review) => directionSampleReviewSchema.parse(review))
      assertVerifiedDirectionSampleReviews(event.reviews)
      {
        const group = next.groups.find((item) => item.productId === event.productId)!
        if (group.sourceImageIds.length !== 1) throw new Error('Deterministic direction sample scoring requires exactly one source image')
        const source = next.sourceImages.find((item) => item.id === group.primaryImageId)
        const binding = verifiedSampleReviewBindings.get(event.reviews)
        if (!source || !binding || binding.sourceImageHash !== source.hash
          || binding.candidateIds.length !== candidates.length
          || binding.candidateIds.some((id) => !candidates.some((candidate) => candidate.id === id))) {
          throw new Error('Direction sample scores are not bound to the current source image and candidates')
        }
      }
      const selection = selectDirectionFromRealSamples(candidates, event.reviews)
      next.directionCandidates = { ...next.directionCandidates, [event.productId]: candidates }
      next.directionReviews = { ...next.directionReviews, [event.productId]: reviews }
      assertVerifiedAgentDirectionSampleEvidence(event.evidence)
      next.directionSampleEvidence = { ...next.directionSampleEvidence, [event.productId]: event.evidence }
      next.selectedDirections = { ...next.selectedDirections, [event.productId]: selection.decision }
      next.phase = next.groups.every((group) => next.selectedDirections[group.productId]) ? 'direction-selection' : 'direction-sampling'
      break
    }
    case 'direction-overridden': {
      if (!next.groups.some((group) => group.productId === event.productId)) throw new Error('Unknown product group: ' + event.productId)
      const candidates = next.directionCandidates[event.productId] ?? []
      const reviews = next.directionReviews[event.productId] ?? []
      if (candidates.length !== AGENT_DIRECTION_SAMPLE_COUNT || reviews.length !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction override requires three real sample reviews')
      const candidate = candidates.find((item) => item.id === event.candidateId)
      const review = reviews.find((item) => item.candidateId === event.candidateId)
      if (!candidate || !review) throw new Error('Direction override must select an already reviewed candidate: ' + event.candidateId)
      if (!isPassingSample(review.scores)) throw new Error('Direction override cannot select a sample that fails fidelity or score thresholds')
      next.selectedDirections = {
        ...next.selectedDirections,
        [event.productId]: {
          status: 'selected',
          candidateId: candidate.id,
          selectionMethod: 'explicit-user-override',
          reason: event.reason.trim() || 'Explicit user override',
          totalScore: totalScore(review.scores),
          scores: review.scores,
          ranking: reviews.map((item) => ({ candidateId: item.candidateId, totalScore: totalScore(item.scores), passed: isPassingSample(item.scores) })),
        },
      }
      next.phase = next.groups.every((group) => next.selectedDirections[group.productId]) ? 'direction-selection' : 'direction-sampling'
      break
    }
    case 'delivery-planned': {
      // Zod preserves explicitly present optional keys whose value is undefined; JSON state does not.
      // Normalize through JSON before signing so canonical HMAC input and restored bytes agree.
      const delivery = agentDeliveryContractSchema.parse(JSON.parse(JSON.stringify(agentDeliveryContractSchema.parse(event.delivery))) as unknown)
      assertAgentDeliveryMatchesState(delivery, {
        groups: next.groups,
        sourceImages: next.sourceImages,
        selectedDirections: next.selectedDirections,
      })
      if (!next.categoryProfile) throw new Error('Delivery requires a bound category profile')
      for (const product of delivery.products) {
        if (product.categoryProfileVersion !== next.categoryProfile.version || product.categoryId !== next.categoryProfile.categoryId) {
          throw new Error('Delivery product category profile does not match the current task: ' + product.productId)
        }
      }
      next.delivery = delivery
      break
    }
    case 'answers-requested': {
      const questions = event.questions.map((question) => blockingQuestionSchema.parse(question))
      if (questions.length === 0) throw new Error('At least one blocking question is required')
      const ids = questions.map((question) => question.id)
      if (new Set(ids).size !== ids.length) throw new Error('Blocking question IDs must be unique')
      next.phase = 'awaiting-user'
      next.resumePhase = event.resumePhase
      next.blockingQuestions = questions
      break
    }
    case 'answers-submitted': {
      const questionIds = new Set(next.blockingQuestions.map((question) => question.id))
      for (const answerId of Object.keys(event.answers)) {
        if (!questionIds.has(answerId)) throw new Error('Answer references an unknown blocking question: ' + answerId)
      }
      for (const question of next.blockingQuestions) {
        const answer = event.answers[question.id]?.trim()
        if (question.required && !answer) throw new Error('A required blocking question was not answered: ' + question.id)
        if (question.choices && answer && !question.choices.includes(answer)) throw new Error('Answer is not an allowed choice: ' + question.id)
      }
      next.answers = { ...next.answers, ...event.answers }
      next.blockingQuestions = []
      next.phase = next.resumePhase ?? 'analysis'
      delete next.resumePhase
      break
    }
    case 'production-started':
      assertAgentDeliveryMatchesState(next.delivery, {
        groups: next.groups,
        sourceImages: next.sourceImages,
        selectedDirections: next.selectedDirections,
      })
      if (!canStartAgentProductionUnsafe(next)) throw new Error('Every product group requires a selected direction before production')
      next.phase = 'production'
      break
    case 'production-completed': {
      assertVerifiedAgentProductionRun(event.productionRun)
      const run = event.productionRun
      if (run.taskId !== next.taskId) throw new Error('Production run belongs to a different agent task')
      if (JSON.stringify(run.sourceImages) !== JSON.stringify(next.sourceImages)) throw new Error('Production run source images do not match the current task')
      if (JSON.stringify(run.groups) !== JSON.stringify(next.groups)) throw new Error('Production run groups do not match the current task')
      if (canonicalJson(run.productAnalyses) !== canonicalJson(next.productAnalyses)) throw new Error('Production run product analyses do not match the current task')
      if (canonicalJson(run.categoryProfile) !== canonicalJson(next.categoryProfile)) throw new Error('Production run category profile does not match the current task')
      if (!sameStringSet([...run.productIds], next.groups.map((group) => group.productId))) throw new Error('Production run must cover exactly the current product groups')
      for (const group of next.groups) {
        const selected = next.selectedDirections[group.productId]
        if (selected?.status !== 'selected' || run.directions[group.productId] !== selected.candidateId) throw new Error('Production run direction does not match the selected direction: ' + group.productId)
      }
      assertVerifiedAgentAssetReferences(run.assets)
      assertAgentAssetsMatchDelivery(next.delivery, run.assets)
      const assets = run.assets.map((asset) => agentAssetReferenceSchema.parse(asset))
      if (assets.length === 0) throw new Error('Production must return at least one asset')
      for (const group of next.groups) {
        if (!assets.some((asset) => asset.productId === group.productId)) throw new Error('Production did not produce an asset for product group: ' + group.productId)
      }
      next.phase = 'review'
      next.assets = assets
      next.productionRun = {
        taskId: run.taskId,
        productIds: [...run.productIds],
        directions: { ...run.directions },
        sourceImages: next.sourceImages,
        groups: next.groups,
        productAnalyses: next.productAnalyses,
        categoryProfile: next.categoryProfile!,
        assets,
        ...(run.execution ? { execution: run.execution } : {}),
      }
      next.review = { status: 'not-started', assetIds: assets.map((asset) => asset.assetId) }
      if (next.delivery) next.delivery = bindAgentDeliveryAssets(next.delivery, assets, 'not-started')
      break
    }
    case 'review-completed':
      if (next.assets.length === 0) throw new Error('Review requires produced assets')
      if (event.status === 'failed') {
        next.phase = 'failed'
        next.review = { status: 'failed', assetIds: next.assets.map((asset) => asset.assetId), reason: 'Asset review failed; packaging is blocked' }
        next.failure = { code: 'review-failed', message: 'Asset review failed; packaging is blocked' }
      } else {
        next.phase = 'packaging'
        next.review = { status: 'passed', assetIds: next.assets.map((asset) => asset.assetId) }
      }
      if (next.delivery) next.delivery = bindAgentDeliveryAssets(next.delivery, next.assets, event.status)
      break
    case 'package-created': {
      assertVerifiedAgentPackageManifest(event.manifest)
      const manifest = event.manifest
      if (manifest.taskId !== next.taskId) throw new Error('Package manifest belongs to a different agent task')
      if (!sameStringSet(manifest.productIds, next.groups.map((group) => group.productId))) throw new Error('Package manifest must cover exactly the current product groups')
      if (JSON.stringify(manifest.assets) !== JSON.stringify(next.assets)) throw new Error('Package manifest assets do not match the produced assets')
      if (manifest.reviewStatus !== next.review.status) throw new Error('Package manifest review status does not match the current review')
      if (manifest.baseRevision !== current.revision || manifest.baseStateHash !== sha256(JSON.stringify(current, null, 2) + '\n')) {
        throw new Error('Package manifest is not bound to the current packaging state')
      }
      let verifiedPackage: ReturnType<typeof verifyAgentPackagePathSync>
      try {
        verifiedPackage = verifyAgentPackagePathSync(current, manifest.packagePath, manifest.createdAt)
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new Error('Package path does not exist or cannot be read')
        throw error
      }
      if (verifiedPackage.hash !== manifest.packageHash) throw new Error('Package hash does not match the verified manifest')
      next.phase = 'completed'
      next.packagePath = manifest.packagePath
      next.packageManifest = manifest
      break
    }
    case 'failed':
      next.phase = 'failed'
      next.failure = { code: event.code, message: event.message }
      break
  }
  next.transitions.push({
    from: current.phase,
    to: next.phase,
    event: event.type,
    at: now,
    ...(event.type === 'answers-submitted' ? { resumePhase: current.resumePhase } : {}),
  })
  const parsed = deepFreeze(agentTaskStateSchema.parse(next)) as AgentTaskState
  const trusted = current.stateSignature || options.storageKey
    ? deepFreeze(agentTaskStateSchema.parse({ ...parsed, stateSignature: signAgentTaskState(parsed, options.storageKey!) })) as AgentTaskState
    : parsed
  trustedTaskStates.add(trusted)
  return trusted
}

export function canStartAgentProduction(state: AgentTaskState): boolean {
  return canStartAgentProductionUnsafe(parseTrustedTaskState(state))
}

export function getNextAgentTaskAction(state: AgentTaskState, requireDelivery = false): string {
  const current = parseTrustedTaskState(state)
  switch (current.phase) {
    case 'intake': return 'group-source-images'
    case 'analysis': return 'analyze-product-groups'
    case 'direction-sampling': return 'generate-three-real-direction-samples'
    case 'direction-selection': return requireDelivery && !current.delivery ? 'plan-agent-delivery' : canStartAgentProductionUnsafe(current) ? 'start-production' : 'resolve-blocked-directions'
    case 'awaiting-user': return 'wait-for-user-answers'
    case 'production': return 'generate-assets'
    case 'review': return 'review-assets'
    case 'packaging': return 'create-package-directory'
    case 'completed': return 'none'
    case 'failed': return 'inspect-failure'
  }
}

export function askUserOnce(state: AgentTaskState, questions: BlockingQuestion[], now?: string, options: TransitionAgentTaskOptions = {}): AgentTaskState {
  const current = parseTrustedTaskState(state)
  if (current.phase === 'awaiting-user') throw new Error('Blocking questions must be aggregated into one user request')
  if (current.blockingQuestions.length > 0) throw new Error('Blocking questions are already pending')
  return transitionAgentTask(state, { type: 'answers-requested', questions, resumePhase: current.phase as AgentResumePhase }, now, options)
}

export function submitUserAnswers(state: AgentTaskState, answers: Record<string, string>, now?: string, options: TransitionAgentTaskOptions = {}): AgentTaskState {
  return transitionAgentTask(state, { type: 'answers-submitted', answers }, now, options)
}

export async function buildAgentPackageManifest(state: AgentTaskState, packagePath: string, now = new Date().toISOString(), warnings: readonly string[] = []): Promise<VerifiedAgentPackageManifest> {
  const current = parseTrustedTaskState(state)
  if (current.phase !== 'packaging') throw new Error('Package manifest can only be built after review passes')
  if (current.review.status !== 'passed') throw new Error('Package manifest requires a passed review record')
  if (current.assets.length === 0) throw new Error('Package manifest requires at least one asset')
  for (const group of current.groups) {
    if (!current.assets.some((asset) => asset.productId === group.productId)) throw new Error('Package manifest is missing an asset for product group: ' + group.productId)
  }
  const verifiedPackage = await verifyAgentPackagePath(current, packagePath, now)
  const normalizedPath = await realpath(resolve(packagePath.trim()))
  const manifest = deepFreeze(agentPackageManifestSchema.parse({
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: current.taskId,
    baseRevision: current.revision,
    baseStateHash: sha256(JSON.stringify(current, null, 2) + '\n'),
    packagePath: normalizedPath,
    packageHash: verifiedPackage.hash,
    createdAt: now,
    reviewStatus: current.review.status,
    productIds: current.groups.map((group) => group.productId),
    assets: current.assets,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  })) as VerifiedAgentPackageManifest
  verifiedPackageManifests.add(manifest)
  return manifest
}

/**
 * Explicit host-driven migration for pre-analysis v6 states. The caller must
 * supply the trusted v6 high-water hash; ordinary load/restore never migrate.
 */
export async function migrateAgentTaskStateFromV6(input: unknown, options: MigrateAgentTaskStateFromV6Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Legacy agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Legacy agent task state must be an object')
  const legacy = input as Record<string, unknown>
  if (legacy.schemaVersion !== LEGACY_AGENT_TASK_SCHEMA_VERSION) throw new Error('Legacy agent task state must use schema version 6')
  if (Object.hasOwn(legacy, 'productAnalyses') || Object.hasOwn(legacy, 'categoryProfile')) {
    throw new Error('Legacy agent task state must not contain product analysis data')
  }
  if (typeof legacy.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(legacy.stateSignature)
    || !verifyAgentTaskStateSignature(legacy, legacy.stateSignature, options.storageKey)) {
    throw new Error('Legacy agent task state signature is invalid')
  }
  if (!['intake', 'analysis'].includes(String(legacy.phase))
    && !(legacy.phase === 'awaiting-user' && legacy.resumePhase === 'analysis')) {
    throw new Error('Only pre-analysis legacy agent task states can be migrated')
  }
  // Every v6 field is a v7 field; adding the empty v7 analysis collection lets
  // the current strict schema enforce all legacy structural invariants.
  const parsed = agentTaskStateSchema.parse({ ...legacy, schemaVersion: AGENT_TASK_SCHEMA_VERSION, productAnalyses: [], directionSampleEvidence: {} }) as AgentTaskState
  if (!['intake', 'analysis'].includes(parsed.phase)
    && !(parsed.phase === 'awaiting-user' && parsed.resumePhase === 'analysis')) {
    throw new Error('Only pre-analysis legacy agent task states can be migrated')
  }
  const sourceImages = await verifySourceImages(parsed.sourceImages)
  if (parsed.taskId !== createAgentTaskId(sourceImages)) {
    throw new Error('Task ID does not match the verified source image identity')
  }
  parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  const next = agentTaskStateSchema.parse({
    ...parsed,
    revision: parsed.revision + 1,
    previousStateHash: options.baseStateHash,
    transitions: [...parsed.transitions, {
      from: parsed.phase,
      to: parsed.phase,
      event: 'schema-migrated-v6-to-v8',
      at: options.now ?? new Date().toISOString(),
      ...(parsed.phase === 'awaiting-user' ? { resumePhase: parsed.resumePhase } : {}),
    }],
    stateSignature: undefined,
  }) as AgentTaskState
  const signed = deepFreeze(agentTaskStateSchema.parse({
    ...next,
    stateSignature: signAgentTaskState(next, options.storageKey),
  })) as AgentTaskState
  const trusted = deepFreeze(signed) as AgentTaskState
  verifiedSourceImages.add(trusted.sourceImages)
  trustedTaskStates.add(trusted)
  return trusted
}

/**
 * Explicit host-driven migration for v7 states that have not recorded direction
 * samples. Existing sample decisions cannot be upgraded into trusted evidence.
 */
export async function migrateAgentTaskStateFromV7(input: unknown, options: MigrateAgentTaskStateFromV7Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Previous agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Previous agent task state must be an object')
  const previous = input as Record<string, unknown>
  if (previous.schemaVersion !== PREVIOUS_AGENT_TASK_SCHEMA_VERSION) throw new Error('Previous agent task state must use schema version 7')
  if (Object.hasOwn(previous, 'directionSampleEvidence')) throw new Error('Previous agent task state must not contain direction sample evidence')
  if (typeof previous.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(previous.stateSignature)
    || !verifyAgentTaskStateSignature(previous, previous.stateSignature, options.storageKey)) {
    throw new Error('Previous agent task state signature is invalid')
  }
  const parsed = agentTaskStateSchema.parse({ ...previous, schemaVersion: AGENT_TASK_SCHEMA_VERSION, directionSampleEvidence: {} }) as AgentTaskState
  if (Object.keys(parsed.directionCandidates).length || Object.keys(parsed.directionReviews).length || Object.keys(parsed.selectedDirections).length) {
    throw new Error('Only v7 states without direction sample decisions can be migrated')
  }
  if (!['intake', 'analysis', 'direction-sampling'].includes(parsed.phase)
    && !(parsed.phase === 'awaiting-user' && parsed.resumePhase && ['intake', 'analysis', 'direction-sampling'].includes(parsed.resumePhase))) {
    throw new Error('Only v7 states before direction sample review can be migrated')
  }
  const sourceImages = await verifySourceImages(parsed.sourceImages)
  if (parsed.taskId !== createAgentTaskId(sourceImages)) throw new Error('Task ID does not match the verified source image identity')
  parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  const next = agentTaskStateSchema.parse({
    ...parsed,
    revision: parsed.revision + 1,
    previousStateHash: options.baseStateHash,
    transitions: [...parsed.transitions, {
      from: parsed.phase,
      to: parsed.phase,
      event: 'schema-migrated-v7-to-v8',
      at: options.now ?? new Date().toISOString(),
      ...(parsed.phase === 'awaiting-user' ? { resumePhase: parsed.resumePhase } : {}),
    }],
    stateSignature: undefined,
  }) as AgentTaskState
  const signed = deepFreeze(agentTaskStateSchema.parse({
    ...next,
    stateSignature: signAgentTaskState(next, options.storageKey),
  })) as AgentTaskState
  const trusted = deepFreeze(signed) as AgentTaskState
  verifiedSourceImages.add(trusted.sourceImages)
  trustedTaskStates.add(trusted)
  return trusted
}

export async function restoreAgentTaskState(input: unknown, options: RestoreAgentTaskStateOptions): Promise<AgentTaskState> {
  if (!Number.isInteger(options.minimumRevision) || options.minimumRevision < 0) throw new Error('Minimum agent task revision must be a non-negative integer')
  const state = agentTaskStateSchema.parse(input) as AgentTaskState
  if (!state.stateSignature) throw new Error('Restoring an agent task state requires a state signature')
  if (!verifyAgentTaskStateSignature(state, state.stateSignature, options.storageKey)) {
    throw new Error('Agent task state signature is invalid')
  }
  if (state.revision < options.minimumRevision) throw new Error('Agent task state revision is older than the persisted high-water mark')
  const sourceImages = await verifySourceImages(state.sourceImages)
  if (state.taskId !== createAgentTaskId(sourceImages)) throw new Error('Task ID does not match the verified source image identity')
  state.sourceImages = sourceImages as unknown as AgentSourceImage[]
  assertAgentDeliveryMatchesState(state.delivery, {
    groups: state.groups,
    sourceImages: state.sourceImages,
    selectedDirections: state.selectedDirections,
  })
  state.directionReviews = Object.fromEntries(await Promise.all(
    Object.entries(state.directionReviews).map(async ([productId, reviews]) => {
      const group = state.groups.find((item) => item.productId === productId)
      if (!group) throw new Error('Direction sample reviews reference an unknown product group')
      const sourceImages = group.sourceImageIds.map((id) => {
        const image = state.sourceImages.find((item) => item.id === id)
        if (!image) throw new Error('Direction sample reviews reference an unknown source image')
        return image
      })
      if (sourceImages.length !== 1) {
        throw new Error('Deterministic direction sample scoring requires exactly one source image')
      }
      return [productId, await verifyDirectionSampleReviews(reviews, {
        ...(sourceImages.length === 1 ? { sourceImage: sourceImages[0] } : {}),
        candidates: state.directionCandidates[productId] ?? [],
      })]
    }),
  )) as unknown as AgentTaskState['directionReviews']
  for (const [productId, evidence] of Object.entries(state.directionSampleEvidence)) {
    const group = state.groups.find((item) => item.productId === productId)
    const analysis = state.productAnalyses.find((item) => item.productId === productId)
    if (!group || !analysis || !state.categoryProfile) throw new Error('Direction sample evidence is missing its product analysis context')
    const verified = await verifyAgentDirectionSampleEvidence(evidence, {
      taskId: state.taskId,
      productId,
      sourceImages: group.sourceImageIds.map((id) => {
        const image = state.sourceImages.find((item) => item.id === id)
        if (!image) throw new Error('Direction sample evidence references an unknown source image')
        return { id: image.id, hash: image.hash }
      }),
      analysis,
      categoryProfile: state.categoryProfile,
      candidates: state.directionCandidates[productId] ?? [],
      reviews: state.directionReviews[productId] ?? [],
    })
    state.directionSampleEvidence[productId] = verified
  }
  if (state.assets.length > 0) state.assets = await verifyAgentAssetReferences(state.assets) as unknown as AgentAssetReference[]
  if (state.phase === 'completed') {
    const manifest = state.packageManifest
    if (!manifest) throw new Error('Completed agent task state requires a package manifest')
    let verifiedPackage: Awaited<ReturnType<typeof verifyAgentPackagePath>>
    try {
      verifiedPackage = await verifyAgentPackagePath(state, manifest.packagePath, manifest.createdAt, { revision: manifest.baseRevision, stateHash: manifest.baseStateHash })
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new Error('Package path does not exist or cannot be read')
      throw error
    }
    if (verifiedPackage.hash !== manifest.packageHash) throw new Error('Package hash does not match the verified manifest')
    if (manifest.baseRevision !== state.revision - 1 || manifest.baseStateHash !== state.previousStateHash) {
      throw new Error('Package manifest is not bound to the completed task predecessor state')
    }
  }
  const trusted = deepFreeze(state) as AgentTaskState
  verifiedSourceImages.add(trusted.sourceImages)
  trustedTaskStates.add(trusted)
  return trusted
}

export function createAgentTaskId(sourceImages: VerifiedAgentSourceImages): string {
  assertVerifiedAgentSourceImages(sourceImages)
  const identity = sourceImages.map((image) => ({ id: image.id, hash: image.hash })).sort((a, b) => compareCodeUnits(a.id, b.id))
  return 'agent_task_' + sha256(JSON.stringify(identity)).slice(0, 24)
}
