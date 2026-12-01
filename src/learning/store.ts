import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  AppearanceLedgerEntry,
  DesignPreference,
  DirectionChoice,
  GenerationRunRecord,
  LearningEvent,
  LearningEventType,
  LearningSummary,
  PromptRunRecord,
  StructuredPrompt,
  StyleFeedback,
  StylePlanningContext,
} from '../core/types.js'
import { applyLearningSchema } from './schema.js'

export interface LearningStore {
  readonly databasePath: string
  close(): void
  recordPromptRun(input: RecordPromptRunInput): PromptRunRecord
  recordGenerationRun(input: RecordGenerationRunInput): GenerationRunRecord
  upsertDesignPreference(input: UpsertDesignPreferenceInput): DesignPreference
  recordAppearance(input: RecordAppearanceInput): AppearanceLedgerEntry
  recordDirectionChoice(input: RecordDirectionChoiceInput): DirectionChoice
  hasDirectionChoice(id: string): boolean
  recordStyleFeedback(input: RecordStyleFeedbackInput): StyleFeedback
  recordLearningEvent(input: RecordLearningEventInput): LearningEvent
  getStylePlanningContext(categoryId?: string): StylePlanningContext
  getLearningSummary(): LearningSummary
}

type Timestamped<T> = Omit<T, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: string | undefined
  createdAt?: string | undefined
  updatedAt?: string | undefined
}

export type RecordPromptRunInput = Timestamped<PromptRunRecord>
export type RecordGenerationRunInput = Timestamped<GenerationRunRecord>
export type RecordAppearanceInput = Timestamped<AppearanceLedgerEntry>
export type RecordDirectionChoiceInput = Timestamped<DirectionChoice>
export type RecordStyleFeedbackInput = Timestamped<StyleFeedback> & { scope?: string | undefined }
export type RecordLearningEventInput = Omit<Timestamped<LearningEvent>, 'updatedAt'> & { updatedAt?: string | undefined }
export type UpsertDesignPreferenceInput = Omit<Timestamped<DesignPreference>, 'weight'> & { weight?: number | undefined; weightDelta?: number | undefined }

const feedbackWeight = { accepted: 1, rejected: -1, 'needs-work': -0.25 } as const

function jsonValue<T>(value: T): string {
  return JSON.stringify(value)
}

function parseJson<T>(text: string): T {
  return JSON.parse(text) as T
}

export function openLearningStore(options?: { dataDir?: string; databasePath?: string }): LearningStore {
  const databasePath = options?.databasePath ?? resolve(
    options?.dataDir ?? process.env.DATA_DIR ?? resolve(process.cwd(), 'data'),
    'product-designer.sqlite',
  )
  mkdirSync(dirname(databasePath), { recursive: true })
  const database = new DatabaseSync(databasePath)
  database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL')
  applyLearningSchema(database)

  function timestamps(input: { createdAt?: string | undefined; updatedAt?: string | undefined }): { createdAt: string; updatedAt: string } {
    const createdAt = input.createdAt ?? new Date().toISOString()
    return { createdAt, updatedAt: input.updatedAt ?? createdAt }
  }

  function transaction<T>(work: () => T): T {
    database.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      database.exec('COMMIT')
      return result
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }

  function promptFromRow(row: Record<string, unknown>): PromptRunRecord {
    return {
      id: String(row.id),
      inputHash: String(row.input_hash),
      prompt: parseJson<StructuredPrompt>(String(row.prompt_json)),
      model: row.model == null ? undefined : String(row.model),
      version: String(row.version),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }

  function generationFromRow(row: Record<string, unknown>): GenerationRunRecord {
    return {
      id: String(row.id),
      productId: String(row.product_id),
      assetId: String(row.asset_id),
      providerId: String(row.provider_id),
      promptRunId: row.prompt_run_id == null ? undefined : String(row.prompt_run_id),
      seed: row.seed == null ? undefined : Number(row.seed),
      status: row.status === 'failed' ? 'failed' : 'completed',
      usage: parseJson<GenerationRunRecord['usage']>(String(row.usage_json)),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }

  function preferenceFromRow(row: Record<string, unknown>): DesignPreference {
    return {
      id: String(row.id), scope: String(row.scope), key: String(row.key),
      value: String(row.value), weight: Number(row.weight),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }
  }

  function appearanceFromRow(row: Record<string, unknown>): AppearanceLedgerEntry {
    return {
      id: String(row.id), productId: String(row.product_id), directionId: String(row.direction_id),
      choice: row.choice as AppearanceLedgerEntry['choice'], reason: String(row.reason),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }
  }

  function directionFromRow(row: Record<string, unknown>): DirectionChoice {
    return {
      id: String(row.id), productId: String(row.product_id), candidateId: String(row.candidate_id),
      selected: Number(row.selected) === 1,
      feedback: row.feedback == null ? undefined : String(row.feedback),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }
  }

  function feedbackFromRow(row: Record<string, unknown>): StyleFeedback {
    return {
      id: String(row.id), assetId: String(row.asset_id), styleId: String(row.style_id),
      outcome: row.outcome as StyleFeedback['outcome'],
      score: row.score == null ? undefined : Number(row.score),
      note: row.note == null ? undefined : String(row.note),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }
  }

  function eventFromRow(row: Record<string, unknown>): LearningEvent {
    return {
      id: String(row.id), productId: String(row.product_id),
      assetId: row.asset_id == null ? undefined : String(row.asset_id),
      eventType: row.event_type as LearningEventType,
      payload: parseJson<Record<string, unknown>>(String(row.payload_json)),
      createdAt: String(row.created_at),
    }
  }

  return {
    databasePath,
    close() { database.close() },
    recordPromptRun(input) {
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        database.prepare(`INSERT OR IGNORE INTO prompt_runs
          (id, input_hash, prompt_json, model, version, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.inputHash, jsonValue(input.prompt), input.model ?? null, input.version, times.createdAt, times.updatedAt)
        const row = database.prepare('SELECT * FROM prompt_runs WHERE input_hash = ?').get(input.inputHash) as Record<string, unknown> | undefined
        if (!row) throw new Error('Failed to record prompt run')
        return promptFromRow(row)
      })
    },
    recordGenerationRun(input) {
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        database.prepare(`INSERT OR IGNORE INTO generation_runs
          (id, product_id, asset_id, provider_id, prompt_run_id, seed, status, usage_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.productId, input.assetId, input.providerId, input.promptRunId ?? null,
            input.seed ?? null, input.status, jsonValue(input.usage), times.createdAt, times.updatedAt)
        return generationFromRow(database.prepare('SELECT * FROM generation_runs WHERE id = ?').get(id) as Record<string, unknown>)
      })
    },
    upsertDesignPreference(input) {
      if (input.weight !== undefined && !Number.isFinite(input.weight)) throw new Error('weight must be finite')
      if (input.weightDelta !== undefined && !Number.isFinite(input.weightDelta)) throw new Error('weightDelta must be finite')
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        const existing = database.prepare('SELECT * FROM design_preferences WHERE scope = ? AND key = ? AND value = ?')
          .get(input.scope, input.key, input.value) as Record<string, unknown> | undefined
        if (existing) {
          const weight = input.weight ?? Number(existing.weight) + (input.weightDelta ?? 1)
          database.prepare('UPDATE design_preferences SET weight = ?, updated_at = ? WHERE scope = ? AND key = ? AND value = ?')
            .run(weight, times.updatedAt, input.scope, input.key, input.value)
          return preferenceFromRow(database.prepare('SELECT * FROM design_preferences WHERE scope = ? AND key = ? AND value = ?')
            .get(input.scope, input.key, input.value) as Record<string, unknown>)
        }
        database.prepare(`INSERT INTO design_preferences
          (id, scope, key, value, weight, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.scope, input.key, input.value,
            input.weight ?? input.weightDelta ?? 1, times.createdAt, times.updatedAt)
        return preferenceFromRow(database.prepare('SELECT * FROM design_preferences WHERE scope = ? AND key = ? AND value = ?')
          .get(input.scope, input.key, input.value) as Record<string, unknown>)
      })
    },
    recordAppearance(input) {
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        database.prepare(`INSERT OR IGNORE INTO appearance_ledger
          (id, product_id, direction_id, choice, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.productId, input.directionId, input.choice, input.reason, times.createdAt, times.updatedAt)
        return appearanceFromRow(database.prepare('SELECT * FROM appearance_ledger WHERE id = ?').get(id) as Record<string, unknown>)
      })
    },
    recordDirectionChoice(input) {
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        database.prepare(`INSERT OR IGNORE INTO direction_choices
          (id, product_id, candidate_id, selected, feedback, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.productId, input.candidateId, input.selected ? 1 : 0, input.feedback ?? null,
            times.createdAt, times.updatedAt)
        return directionFromRow(database.prepare('SELECT * FROM direction_choices WHERE id = ?').get(id) as Record<string, unknown>)
      })
    },
    hasDirectionChoice(id) {
      return database.prepare('SELECT 1 FROM direction_choices WHERE id = ?').get(id) !== undefined
    },
    recordStyleFeedback(input) {
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        const inserted = database.prepare(`INSERT OR IGNORE INTO style_feedback
          (id, asset_id, style_id, outcome, score, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.assetId, input.styleId, input.outcome, input.score ?? null, input.note ?? null,
            times.createdAt, times.updatedAt).changes
        if (inserted > 0) {
          const scope = input.scope ?? 'global'
          const existing = database.prepare('SELECT * FROM design_preferences WHERE scope = ? AND key = ? AND value = ?')
            .get(scope, 'style_direction', input.styleId) as Record<string, unknown> | undefined
          if (existing) {
            database.prepare('UPDATE design_preferences SET weight = ?, updated_at = ? WHERE scope = ? AND key = ? AND value = ?')
              .run(Number(existing.weight) + feedbackWeight[input.outcome], times.updatedAt, scope, 'style_direction', input.styleId)
          } else {
            database.prepare(`INSERT INTO design_preferences
              (id, scope, key, value, weight, created_at, updated_at) VALUES (?, ?, 'style_direction', ?, ?, ?, ?)`)
              .run(randomUUID(), scope, input.styleId, feedbackWeight[input.outcome], times.createdAt, times.updatedAt)
          }
        }
        return feedbackFromRow(database.prepare('SELECT * FROM style_feedback WHERE id = ?').get(id) as Record<string, unknown>)
      })
    },
    recordLearningEvent(input) {
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        database.prepare(`INSERT OR IGNORE INTO learning_events
          (id, product_id, asset_id, event_type, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.productId, input.assetId ?? null, input.eventType, jsonValue(input.payload), times.createdAt, times.updatedAt)
        return eventFromRow(database.prepare('SELECT * FROM learning_events WHERE id = ?').get(id) as Record<string, unknown>)
      })
    },
    getStylePlanningContext(categoryId) {
      const scopes = categoryId === undefined ? ['global'] : [`category:${categoryId}`, 'global']
      for (const scope of scopes) {
        const row = database.prepare(`SELECT value, SUM(weight) AS net_weight
          FROM design_preferences WHERE scope = ? AND key = 'style_direction'
          GROUP BY value HAVING SUM(weight) > 0 ORDER BY net_weight DESC, value ASC LIMIT 1`)
          .get(scope) as { value: string; net_weight: number } | undefined
        if (row) {
          return {
            preferredStyleDirectionId: row.value,
            reasons: [`${scope} 范围内 style_direction 的净权重为 ${row.net_weight}，为当前最高正值。`],
          }
        }
      }
      return { reasons: [] }
    },
    getLearningSummary() {
      const count = (table: string): number => Number(
        (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count,
      )
      return {
        databasePath,
        promptRuns: count('prompt_runs'),
        generationRuns: count('generation_runs'),
        preferences: count('design_preferences'),
        appearanceEntries: count('appearance_ledger'),
        directionChoices: count('direction_choices'),
        styleFeedback: count('style_feedback'),
        events: count('learning_events'),
      }
    },
  }
}
