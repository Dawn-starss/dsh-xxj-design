import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import type { ImageProvider } from '../core/types.ts'
import {
  produceVerifiedAgentDirectionSampleSet,
  type AgentDirectionSampleReviewer,
  type AgentDirectionExecutionSettings,
} from '../agent/directionSamples.ts'
import {
  getNextAgentTaskAction,
  transitionAgentTask,
  verifyDirectionSampleReviews,
  type AgentTaskPhase,
  type AgentTaskState,
} from '../agent/interaction.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import { AGENT_DIRECTION_SAMPLE_SCORER_NAME, scoreAgentDirectionSample } from '../agent/directionSampleScorer.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentDirectionSampleToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly provider: ImageProvider
  readonly workflowPath: string | (() => Promise<string> | string)
  readonly execution?: AgentDirectionExecutionSettings | (() => Promise<AgentDirectionExecutionSettings> | AgentDirectionExecutionSettings)
  readonly outputDirectory: string
  readonly providerOutputRoot: string
  readonly requireDelivery?: boolean
  readonly reviewer?: AgentDirectionSampleReviewer
  readonly now?: (() => string) | undefined
  readonly cleanupStagingDirectory?: ((directory: string) => Promise<void>) | undefined
}

export interface SampleAgentDirectionsToolInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly productId: string
}

export interface SampleAgentDirectionsToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly productId: string
  readonly sampleSetId: string
  readonly reviews: readonly {
    readonly candidateId: string
    readonly scores: Readonly<Record<string, number>>
    readonly issues: readonly string[]
  }[]
  readonly selectedDirection: unknown
  readonly warnings?: readonly string[]
}

export const sampleAgentDirectionsInputSchema = z.object({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
  productId: z.string().min(1),
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

const directionSamplePublicationTails = new Map<string, Promise<void>>()

function withDirectionSamplePublicationLock<T>(key: string, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  const previous = directionSamplePublicationTails.get(key) ?? Promise.resolve()
  let releaseTurn!: () => void
  const turn = new Promise<void>((resolveTurn) => { releaseTurn = resolveTurn })
  const tail = previous.then(() => turn)
  directionSamplePublicationTails.set(key, tail)
  void tail.then(() => {
    if (directionSamplePublicationTails.get(key) === tail) directionSamplePublicationTails.delete(key)
  })

  return new Promise<T>((resolveOperation, rejectOperation) => {
    let callerSettled = false
    let operationStarted = false
    let turnReleased = false
    const release = () => {
      if (turnReleased) return
      turnReleased = true
      releaseTurn()
    }
    const rejectOnce = (error: unknown) => {
      if (callerSettled) return
      callerSettled = true
      rejectOperation(error)
    }
    const abort = () => {
      if (callerSettled) return
      callerSettled = true
      signal?.removeEventListener('abort', abort)
      if (!operationStarted) release()
      rejectOperation(signal?.reason ?? new Error('Agent direction sample execution aborted'))
    }
    if (signal?.aborted) {
      abort()
      return
    }
    signal?.addEventListener('abort', abort, { once: true })
    void previous.then(() => {
      if (callerSettled) {
        release()
        return
      }
      operationStarted = true
      void Promise.resolve().then(operation).then(
        (value) => {
          signal?.removeEventListener('abort', abort)
          release()
          if (!callerSettled) {
            callerSettled = true
            resolveOperation(value)
          }
        },
        (error) => {
          signal?.removeEventListener('abort', abort)
          release()
          rejectOnce(error)
        },
      )
    })
  })
}

function stateHash(state: unknown): string {
  return sha256(JSON.stringify(state, null, 2) + '\n')
}

const directionPublicationReceiptName = '.agent-direction-publication.json'

interface DirectionPublicationReceipt {
  readonly version: 1
  readonly taskId: string
  readonly productId: string
  readonly sampleSetId: string
}

function directionPublicationReceiptPath(directory: string): string {
  return join(directory, directionPublicationReceiptName)
}

function isNotFoundError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT')
}

async function writeDirectionPublicationReceipt(directory: string, receipt: DirectionPublicationReceipt): Promise<void> {
  const receiptPath = directionPublicationReceiptPath(directory)
  const temporaryPath = receiptPath + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporaryPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })
    await rename(temporaryPath, receiptPath)
  } catch (error) {
    try {
      await rm(temporaryPath, { force: true })
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Direction publication receipt write failed and temporary cleanup failed')
    }
    throw error
  }
}

async function readDirectionPublicationReceipt(
  directory: string,
  taskId: string,
  productId: string,
): Promise<DirectionPublicationReceipt | undefined> {
  let directoryStat
  try {
    directoryStat = await lstat(directory)
  } catch (error) {
    if (isNotFoundError(error)) return undefined
    throw error
  }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error('Direction publication path is not a real directory: ' + directory)
  }
  const receiptPath = directionPublicationReceiptPath(directory)
  let receiptStat
  try {
    receiptStat = await lstat(receiptPath)
  } catch (error) {
    if (isNotFoundError(error)) throw new Error('Direction publication exists without a recovery receipt: ' + directory)
    throw error
  }
  if (!receiptStat.isFile() || receiptStat.isSymbolicLink()) {
    throw new Error('Direction publication receipt is not a regular file: ' + receiptPath)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(receiptPath, 'utf8'))
  } catch (error) {
    throw new AggregateError([error], 'Invalid direction publication receipt: ' + receiptPath)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid direction publication receipt')
  const receipt = parsed as Partial<DirectionPublicationReceipt>
  if (receipt.version !== 1 || receipt.taskId !== taskId || receipt.productId !== productId || typeof receipt.sampleSetId !== 'string' || receipt.sampleSetId.length === 0) {
    throw new Error('Direction publication receipt does not match the requested task and product: ' + receiptPath)
  }
  return { version: 1, taskId, productId, sampleSetId: receipt.sampleSetId }
}

async function removeDirectionPublicationReceipt(directory: string): Promise<void> {
  await rm(directionPublicationReceiptPath(directory), { force: true })
}

async function reconcileDirectionPublication(
  directory: string,
  taskId: string,
  productId: string,
  state: AgentTaskState,
): Promise<void> {
  const receipt = await readDirectionPublicationReceipt(directory, taskId, productId)
  if (!receipt) return
  const existing = state.directionSampleEvidence[productId]
  if (existing) {
    if (existing.sampleSetId === receipt.sampleSetId) {
      await removeDirectionPublicationReceipt(directory)
      throw new Error('Agent task already has committed direction samples for product: ' + productId)
    }
    throw new Error('Direction publication receipt conflicts with committed direction evidence for product: ' + productId)
  }
  await rm(directory, { recursive: true, force: true })
}

/** Create host-bound direction sampling tools; model JSON never carries paths, hashes or provider provenance. */
export function createAgentDirectionSampleTools(options: AgentDirectionSampleToolHostOptions) {
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
  })

  const cleanupStagingDirectory = options.cleanupStagingDirectory ?? (async (directory: string) => {
    await rm(directory, { recursive: true, force: true })
  })

  const reviewer: AgentDirectionSampleReviewer = options.reviewer ?? (async (input) => {
    const result = await scoreAgentDirectionSample({
      candidate: input.candidate,
      sourceImage: input.sourceImage,
      imagePath: input.imagePath,
      imageHash: input.imageHash,
      width: input.width,
      height: input.height,
    })
    return { scores: result.scores, issues: result.issues, scorer: result.scorer }
  })
  const verifiedReviewer: AgentDirectionSampleReviewer = async (input) => {
    const review = await reviewer(input)
    if (review.scorer?.name !== AGENT_DIRECTION_SAMPLE_SCORER_NAME) {
      throw new Error('Agent direction sample reviewer must provide deterministic scorer metadata')
    }
    return review
  }

  const sampleAgentDirections: ToolDefinition<SampleAgentDirectionsToolInput, Promise<SampleAgentDirectionsToolResult>> = {
    name: 'sample_agent_directions',
    description: 'Generate three verified local ComfyUI direction samples for one product and atomically commit their reviews and provenance',
    sideEffects: 'injected-side-effect',
    execute: async (input, context) => {
      const parsed = sampleAgentDirectionsInputSchema.parse(input)
      const publicationKey = JSON.stringify([resolve(options.outputDirectory), parsed.taskId, parsed.productId])
      return withDirectionSamplePublicationLock(publicationKey, context?.signal, async () => {
        const state = await store.load(parsed.taskId)
        if (state.revision !== parsed.expectedRevision) {
          throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
        }
        const baseHash = stateHash(state)
        const at = options.now?.() ?? new Date().toISOString()
        const productDirectoryId = sha256(parsed.productId)
        const finalDirectory = join(resolve(options.outputDirectory), parsed.taskId, productDirectoryId)
        await mkdir(options.outputDirectory, { recursive: true })
        const stagingDirectory = await mkdtemp(join(options.outputDirectory, '.' + parsed.taskId + '-' + productDirectoryId + '-staging-'))
        const stagedOutputDirectory = join(stagingDirectory, 'samples')
        let publishedDirectory: string | undefined
        let producedSampleSetId: string | undefined
        let saveAttempted = false
        let committed: boolean | undefined = false
        let primaryError: unknown
        let failed = false
        let result: SampleAgentDirectionsToolResult | undefined
        const recoveryErrors: unknown[] = []
        const warnings: string[] = []
        try {
          const produced = await produceVerifiedAgentDirectionSampleSet(state, parsed.productId, options.provider, {
            outputDirectory: stagedOutputDirectory,
            providerOutputRoot: options.providerOutputRoot,
            workflowPath: options.workflowPath,
            execution: options.execution,
            reviewer: verifiedReviewer,
            signal: context?.signal,
            now: () => at,
          })
          producedSampleSetId = produced.sampleSetId
          await writeDirectionPublicationReceipt(stagedOutputDirectory, {
            version: 1,
            taskId: parsed.taskId,
            productId: parsed.productId,
            sampleSetId: produced.sampleSetId,
          })
          const latest = await store.load(parsed.taskId)
          if (latest.revision !== parsed.expectedRevision || stateHash(latest) !== baseHash) {
            throw new Error('Agent task changed while direction samples were generated; samples were not committed')
          }
          await reconcileDirectionPublication(finalDirectory, parsed.taskId, parsed.productId, latest)
          await mkdir(join(options.outputDirectory, parsed.taskId), { recursive: true })
          await rename(stagedOutputDirectory, finalDirectory)
          publishedDirectory = finalDirectory
          const publishedReviews = produced.reviews.map((review) => ({
            ...review,
            imagePath: join(finalDirectory, basename(review.imagePath)),
          }))
          const group = latest.groups.find((item) => item.productId === parsed.productId)!
          const sourceImage = latest.sourceImages.find((image) => image.id === group.primaryImageId)!
          const verifiedPublishedReviews = await verifyDirectionSampleReviews(publishedReviews, {
            expectedSampleSetId: produced.sampleSetId,
            sourceImage,
            candidates: produced.candidates,
          })
          const reviewed = transitionAgentTask(latest, {
            type: 'direction-samples-reviewed',
            productId: parsed.productId,
            candidates: produced.candidates,
            reviews: verifiedPublishedReviews,
            evidence: produced.evidence,
          }, at, { storageKey: options.storageKey })
          saveAttempted = true
          await store.save(reviewed)
          committed = true
          result = deepFreeze({
            taskId: reviewed.taskId,
            revision: reviewed.revision,
            phase: reviewed.phase,
            nextAction: getNextAgentTaskAction(reviewed, options.requireDelivery),
            productId: parsed.productId,
            sampleSetId: produced.sampleSetId,
            reviews: publishedReviews.map((review) => ({ candidateId: review.candidateId, scores: review.scores, issues: review.issues })),
            selectedDirection: reviewed.selectedDirections[parsed.productId] ?? null,
          })
          try {
            await removeDirectionPublicationReceipt(finalDirectory)
          } catch (cleanupError) {
            const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
            warnings.push('Direction samples committed, but publication receipt cleanup failed: ' + detail)
          }
        } catch (error) {
          failed = true
          primaryError = error
          if (publishedDirectory) {
            let recoveredCommit: boolean | undefined = false
            if (saveAttempted) {
              try {
                const cold = await store.load(parsed.taskId)
                recoveredCommit = cold.directionSampleEvidence[parsed.productId]?.sampleSetId === producedSampleSetId
              } catch (coldError) {
                recoveredCommit = undefined
                recoveryErrors.push(coldError)
              }
            }
            committed = recoveredCommit
            if (committed === false) {
              try { await rm(publishedDirectory, { recursive: true, force: true }) } catch (cleanupError) { recoveryErrors.push(cleanupError) }
            } else if (committed === true) {
              try { await removeDirectionPublicationReceipt(publishedDirectory) } catch (cleanupError) { recoveryErrors.push(cleanupError) }
            }
          }
        } finally {
          try {
            await cleanupStagingDirectory(stagingDirectory)
          } catch (cleanupError) {
            if (committed && !failed) {
              const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
              warnings.push('Direction samples committed, but staging cleanup failed: ' + detail)
            } else {
              recoveryErrors.push(cleanupError)
            }
          }
        }
        if (failed) {
          if (recoveryErrors.length > 0) {
            throw new AggregateError([primaryError, ...recoveryErrors], 'Direction sample publication or staging cleanup failed; inspect aggregated errors and final evidence')
          }
          throw primaryError
        }
        if (!result) throw new Error('Direction sample tool completed without a result')
        return warnings.length > 0 ? deepFreeze({ ...result, warnings }) : result
      })
    },
  }

  return Object.freeze({ sampleAgentDirections })
}
