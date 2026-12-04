import { join } from 'node:path'
import { rm, unlink } from 'node:fs/promises'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import {
  getNextAgentTaskAction,
  runAgentProduction,
  transitionAgentTask,
  verifyAgentAssetReferences,
  type AgentAssetProducer,
  type AgentAssetReference,
  type AgentTaskPhase,
  type AgentTaskState,
} from '../agent/interaction.ts'
import { createAgentPackageDirectory } from '../agent/packageDirectory.ts'
import { summarizeAgentDelivery, type AgentDeliveryContract, type AgentDeliverySummary } from '../agent/delivery.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentReviewDecision {
  readonly status: 'passed' | 'failed'
  readonly reason?: string | undefined
}

export interface AgentAssetPublication {
  readonly assets: readonly AgentAssetReference[]
  readonly rollback: () => Promise<void> | void
  readonly commit?: (() => Promise<void> | void) | undefined
  readonly warnings?: readonly string[]
}

export interface AgentProductionToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly producer: AgentAssetProducer
  readonly publishAssets?: ((assets: readonly AgentAssetReference[], context: { readonly taskId: string }) => Promise<AgentAssetPublication> | AgentAssetPublication) | undefined
  readonly discardAssets?: ((assets: readonly AgentAssetReference[]) => Promise<void> | void) | undefined
  readonly reviewer: (state: AgentTaskState) => Promise<AgentReviewDecision> | AgentReviewDecision
  readonly packageDirectory: string
  readonly requireDelivery?: boolean
  readonly cleanupPackage?: ((path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>) | undefined
  readonly now?: (() => string) | undefined
}

export interface AgentTaskMutationToolInput {
  readonly taskId: string
  readonly expectedRevision: number
}

export interface AgentProductionToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly assetIds?: readonly string[]
  readonly reviewStatus?: AgentTaskState['review']['status']
  readonly packagePath?: string
  readonly packageHash?: string
  readonly deliverySummary?: AgentDeliverySummary
  readonly delivery?: AgentDeliveryContract
  readonly warnings?: readonly string[]
}

const mutationInputSchema = z.object({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

function stateHash(state: unknown): string {
  return sha256(JSON.stringify(state, null, 2) + '\n')
}

function summarize(state: AgentTaskState): AgentProductionToolResult {
  return deepFreeze({
    taskId: state.taskId,
    revision: state.revision,
    phase: state.phase,
    nextAction: getNextAgentTaskAction(state),
    assetIds: state.assets.map((asset) => asset.assetId),
    reviewStatus: state.review.status,
    ...(state.packagePath ? { packagePath: state.packagePath } : {}),
    ...(state.packageManifest ? { packageHash: state.packageManifest.packageHash } : {}),
    ...(state.packageManifest?.warnings?.length ? { warnings: state.packageManifest.warnings } : {}),
    ...(summarizeAgentDelivery(state.delivery) ? { deliverySummary: summarizeAgentDelivery(state.delivery)! } : {}),
  })
}

/** Create host-bound production, review and delivery-folder tools; model JSON never supplies asset paths or review verdicts. */
export function createAgentProductionTools(options: AgentProductionToolHostOptions) {
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
  })

  const loadExpected = async (input: AgentTaskMutationToolInput): Promise<AgentTaskState> => {
    const parsed = mutationInputSchema.parse(input)
    const state = await store.load(parsed.taskId)
    if (state.revision !== parsed.expectedRevision) {
      throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
    }
    return state
  }

  const startAgentProduction: ToolDefinition<AgentTaskMutationToolInput, Promise<AgentProductionToolResult>> = {
    name: 'start_agent_production',
    description: 'Start production only after every product has a selected verified direction',
    sideEffects: 'local-write',
    execute: async (input) => {
      const state = await loadExpected(input)
      if (options.requireDelivery && !state.delivery) throw new Error('A signed delivery plan is required before production')
      const started = transitionAgentTask(state, { type: 'production-started' }, options.now?.(), { storageKey: options.storageKey })
      await store.save(started)
      return summarize(started)
    },
  }

  const completeAgentProduction: ToolDefinition<AgentTaskMutationToolInput, Promise<AgentProductionToolResult>> = {
    name: 'complete_agent_production',
    description: 'Run the host-injected producer, verify every asset and atomically commit production evidence',
    sideEffects: 'injected-side-effect',
    execute: async (input) => {
      const state = await loadExpected(input)
      if (options.requireDelivery && !state.delivery) throw new Error('A signed delivery plan is required before production')
      const baseHash = stateHash(state)
      let stagedRun: Awaited<ReturnType<typeof runAgentProduction>> | undefined
      let publication: AgentAssetPublication | undefined
      let saveAttempted = false
      try {
        stagedRun = await runAgentProduction(state, options.producer)
        const latest = await store.load(state.taskId)
        if (latest.revision !== state.revision || stateHash(latest) !== baseHash) throw new Error('Agent task changed while production assets were generated; production was not committed')
        if (options.publishAssets) publication = await options.publishAssets(stagedRun.assets, { taskId: latest.taskId })
        const run = publication ? await runAgentProduction(latest, async () => [...publication!.assets], stagedRun.execution) : stagedRun
        const completed = transitionAgentTask(latest, { type: 'production-completed', productionRun: run }, options.now?.(), { storageKey: options.storageKey })
        saveAttempted = true
        await store.save(completed)
        const warnings = [...(publication?.warnings ?? [])]
        if (publication?.commit) {
          try { await publication.commit() } catch (error) { warnings.push('Production assets were committed, but publication finalization failed: ' + (error instanceof Error ? error.message : String(error))) }
        }
        return deepFreeze({ ...summarize(completed), ...(warnings.length > 0 ? { warnings } : {}) })
      } catch (error) {
        const recoveryErrors: unknown[] = []
        if (publication) {
          let committed: boolean | undefined = false
          if (saveAttempted) {
            try {
              const cold = await store.load(state.taskId)
              committed = cold.phase === 'review' && publication.assets.every((asset) => cold.assets.some((saved) => saved.assetId === asset.assetId && saved.hash === asset.hash && saved.path === asset.path))
            } catch (coldError) {
              committed = undefined
              recoveryErrors.push(coldError)
            }
          }
          if (committed === true) {
            try { if (publication.commit) await publication.commit() } catch (commitError) { recoveryErrors.push(commitError) }
          } else if (committed === false) {
            try { await publication.rollback() } catch (rollbackError) { recoveryErrors.push(rollbackError) }
          }
        } else if (stagedRun && options.discardAssets) {
          try { await options.discardAssets(stagedRun.assets) } catch (discardError) { recoveryErrors.push(discardError) }
        }
        if (recoveryErrors.length > 0) {
          throw new AggregateError([error, ...recoveryErrors], 'Production publication recovery is incomplete; publication receipt was preserved')
        }
        throw error
      }
    },
  }

  const reviewAgentAssets: ToolDefinition<AgentTaskMutationToolInput, Promise<AgentProductionToolResult>> = {
    name: 'review_agent_assets',
    description: 'Revalidate produced assets and persist the host reviewer verdict',
    sideEffects: 'local-write',
    execute: async (input) => {
      const state = await loadExpected(input)
      await verifyAgentAssetReferences(state.assets)
      const decision = await options.reviewer(state)
      const reviewed = transitionAgentTask(state, { type: 'review-completed', status: decision.status }, options.now?.(), { storageKey: options.storageKey })
      await store.save(reviewed)
      return summarize(reviewed)
    },
  }

  const packageAgentAssets: ToolDefinition<AgentTaskMutationToolInput, Promise<AgentProductionToolResult>> = {
    name: 'package_agent_assets',
    description: 'Create a verified openable delivery folder after review passes and atomically complete the task',
    sideEffects: 'local-write',
    execute: async (input) => {
      const state = await loadExpected(input)
      const baseHash = stateHash(state)
      const packagePath = join(options.packageDirectory, state.taskId)
      let publishedByThisCall = false
      const manifest = await createAgentPackageDirectory(state, packagePath, options.now?.(), { onPublished: () => { publishedByThisCall = true }, removeDirectory: options.cleanupPackage })
      let saveAttempted = false
      try {
        const latest = await store.load(state.taskId)
        if (latest.revision !== state.revision || stateHash(latest) !== baseHash) throw new Error('Agent task changed while the delivery folder was created; package was not committed')
        const completed = transitionAgentTask(latest, { type: 'package-created', manifest }, options.now?.(), { storageKey: options.storageKey })
        saveAttempted = true
        await store.save(completed)
        return deepFreeze({ ...summarize(completed), ...(completed.delivery ? { delivery: completed.delivery } : {}) })
      } catch (error) {
        const errors: unknown[] = [error]
        if (!saveAttempted && publishedByThisCall) {
          try {
            await (options.cleanupPackage ?? rm)(packagePath, { recursive: true, force: true })
          } catch (cleanupError) {
            errors.push(cleanupError)
          }
        }
        for (const warning of manifest.warnings ?? []) errors.push(new Error('Agent package warning: ' + warning))
        if (errors.length > 1) {
          throw new AggregateError(errors, errors.length > 2
            ? 'Agent package warnings or cleanup failures occurred while task state commit failed'
            : 'Agent package cleanup failed after packaging was not committed')
        }
        throw error
      }
    },
  }

  return Object.freeze({ startAgentProduction, completeAgentProduction, reviewAgentAssets, packageAgentAssets })
}
