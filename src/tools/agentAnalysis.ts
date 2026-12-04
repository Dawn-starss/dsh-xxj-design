import { z } from 'zod'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import {
  analyzeAgentProductGroups,
  type AgentProductAnalyzer,
} from '../agent/productAnalysis.ts'
import {
  getNextAgentTaskAction,
  type AgentTaskPhase,
} from '../agent/interaction.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentAnalysisToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly analyzer: AgentProductAnalyzer
  readonly categoryProfile: CategoryProfile
  readonly now?: (() => string) | undefined
}

export interface AnalyzeAgentProductsToolInput {
  readonly taskId: string
  readonly expectedRevision: number
}

export interface AnalyzeAgentProductsToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly analyzedProductIds: readonly string[]
  readonly productAnalyses: readonly ProductFacts[]
  readonly categoryProfile: CategoryProfile
}

export const analyzeAgentProductsInputSchema = z.object({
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

/** Create host-bound Agent analysis tools; model input never carries keys, paths or clocks. */
export function createAgentAnalysisTools(options: AgentAnalysisToolHostOptions) {
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
  })

  const analyzeAgentProducts: ToolDefinition<AnalyzeAgentProductsToolInput, Promise<AnalyzeAgentProductsToolResult>> = {
    name: 'analyze_agent_products',
    description: 'Run the host-injected semantic analyzer, bind facts and category profile to signed task state, and persist the next revision',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = analyzeAgentProductsInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const analyzed = await analyzeAgentProductGroups(
        state,
        options.analyzer,
        options.categoryProfile,
        options.now?.(),
        { storageKey: options.storageKey },
      )
      await store.save(analyzed)
      return deepFreeze({
        taskId: analyzed.taskId,
        revision: analyzed.revision,
        phase: analyzed.phase,
        nextAction: getNextAgentTaskAction(analyzed),
        analyzedProductIds: analyzed.analyzedProductIds,
        productAnalyses: analyzed.productAnalyses,
        categoryProfile: analyzed.categoryProfile!,
      })
    },
  }

  return Object.freeze({ analyzeAgentProducts })
}
