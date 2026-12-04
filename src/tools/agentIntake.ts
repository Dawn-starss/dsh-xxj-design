import { z } from 'zod'
import {
  createAgentTaskFromImages,
  groupAgentProducts,
  type AgentImageInput,
  semanticProductGroupInputSchema,
  type SemanticProductGroupInput,
} from '../agent/intake.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import { getNextAgentTaskAction, type AgentTaskState } from '../agent/interaction.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentIntakeToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly allowedSourceRoots: readonly string[]
  readonly now?: (() => string) | undefined
}

export interface IntakeAgentImagesToolInput {
  readonly images: readonly AgentImageInput[]
}

export interface GroupAgentImagesToolInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly groups: readonly SemanticProductGroupInput[]
}

export interface IntakeAgentImagesToolResult extends AgentTaskToolSummary {
  readonly status: 'created' | 'exists'
}

export interface AgentTaskToolSummary {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskState['phase']
  readonly nextAction: string
  readonly sourceImages: AgentTaskState['sourceImages']
  readonly groups: AgentTaskState['groups']
}

export interface AgentIntakeToolDefinitions {
  readonly intakeAgentImages: ToolDefinition<IntakeAgentImagesToolInput, Promise<IntakeAgentImagesToolResult>>
  readonly groupAgentImages: ToolDefinition<GroupAgentImagesToolInput, Promise<AgentTaskToolSummary>>
}

const taskIdSchema = z.string().regex(/^agent_task_[a-f0-9]{24}$/)
const expectedRevisionSchema = z.number().int().nonnegative()
const agentImageInputSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
}).strict()
const intakeInputSchema = z.object({
  images: z.array(agentImageInputSchema).nonempty(),
}).strict()
const groupInputSchema = z.object({
  taskId: taskIdSchema,
  expectedRevision: expectedRevisionSchema,
  groups: z.array(semanticProductGroupInputSchema).nonempty(),
}).strict()

function summarize(state: AgentTaskState): AgentTaskToolSummary {
  return Object.freeze({
    taskId: state.taskId,
    revision: state.revision,
    phase: state.phase,
    nextAction: getNextAgentTaskAction(state),
    sourceImages: state.sourceImages,
    groups: state.groups,
  })
}

/**
 * Creates host-registered tools with trusted persistence configuration closed over.
 * The storage key and state directory never appear in tool JSON input or output.
 */
export function createAgentIntakeTools(options: AgentIntakeToolHostOptions): AgentIntakeToolDefinitions {
  if (options.allowedSourceRoots.length === 0) {
    throw new Error('At least one allowed source root is required')
  }
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
  })

  const intakeAgentImages: ToolDefinition<IntakeAgentImagesToolInput, Promise<IntakeAgentImagesToolResult>> = {
    name: 'intake_agent_images',
    description: 'Verify 1–N local source images, create a signed agent task, and persist revision 0',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = intakeInputSchema.parse(input)
      const state = await createAgentTaskFromImages({
        images: parsed.images,
        now: options.now?.(),
        storageKey: options.storageKey,
        allowedSourceRoots: options.allowedSourceRoots,
      })
      const status = await store.createIfAbsent(state)
      if (status === 'exists') {
        return Object.freeze({ ...summarize(await store.load(state.taskId)), status })
      }
      return Object.freeze({ ...summarize(state), status })
    },
  }

  const groupAgentImages: ToolDefinition<GroupAgentImagesToolInput, Promise<AgentTaskToolSummary>> = {
    name: 'group_agent_images',
    description: 'Apply a host-agent semantic product partition to an intake task at the expected revision',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = groupInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const grouped = groupAgentProducts(state, parsed.groups, options.now?.(), { storageKey: options.storageKey })
      await store.save(grouped)
      return summarize(grouped)
    },
  }

  return Object.freeze({ intakeAgentImages, groupAgentImages })
}
