import { createHash, randomUUID } from 'node:crypto'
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
import type { PromptAuditRecord } from '../prompt/types.js'

export interface LearningStore {
  readonly databasePath: string
  close(): void
  recordPromptRun(input: RecordPromptRunInput): PromptRunRecord
  getPromptRun(id: string): PromptRunRecord | undefined
  /** Persist every prompt audit ID independently of prompt_runs.input_hash deduplication. */
  recordPromptAudit(input: PromptAuditRecord): PromptAuditRecord
  getPromptAudit(id: string): PromptAuditRecord | undefined
  listPromptAudits(inputHash?: string): PromptAuditRecord[]
  /** Persist one usage-bearing generation attempt, including intermediate failures. */
  recordGenerationAttempt(input: RecordGenerationAttemptInput): GenerationAttemptRecord
  getGenerationAttempt(id: string): GenerationAttemptRecord | undefined
  recordGenerationRun(input: RecordGenerationRunInput): GenerationRunRecord
  upsertDesignPreference(input: UpsertDesignPreferenceInput): DesignPreference
  recordAppearance(input: RecordAppearanceInput): AppearanceLedgerEntry
  recordDirectionChoice(input: RecordDirectionChoiceInput, options?: RecordDirectionChoiceOptions): DirectionChoice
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

export interface GenerationAttemptRecord {
  id: string
  productId: string
  assetId: string
  providerId: string
  promptAuditId?: string | undefined
  generationId?: string | undefined
  attemptNumber: number
  status: 'completed' | 'failed'
  usage: GenerationRunRecord['usage']
  error?: unknown
  createdAt: string
  updatedAt: string
}
export type RecordGenerationAttemptInput = Timestamped<GenerationAttemptRecord>
export type RecordAppearanceInput = Timestamped<AppearanceLedgerEntry>
export type RecordDirectionChoiceInput = Timestamped<DirectionChoice>
export type RecordStyleFeedbackInput = Timestamped<StyleFeedback> & { scope?: string | undefined; productId?: string | undefined }
export interface RecordDirectionChoiceOptions {
  /** When supplied, a newly selected direction is weighted in this same transaction. */
  preferenceScope?: string | undefined
}
export type RecordLearningEventInput = Omit<Timestamped<LearningEvent>, 'updatedAt'> & { updatedAt?: string | undefined }
export type UpsertDesignPreferenceInput = Omit<Timestamped<DesignPreference>, 'weight'> & { weight?: number | undefined; weightDelta?: number | undefined }

const feedbackWeight = { accepted: 1, rejected: -1, 'needs-work': -0.25 } as const
const feedbackAppearanceChoice = { accepted: 'selected', rejected: 'rejected', 'needs-work': 'shortlisted' } as const

// Legacy persisted IDs intentionally hash raw JSON.stringify output for compatibility.
function rawDeterministicId(prefix: string, value: unknown): string {
  return prefix + '_' + createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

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

  let transactionDepth = 0
  let savepointSequence = 0
  function transaction<T>(work: () => T): T {
    const nested = transactionDepth > 0
    const savepoint = 'learning_sp_' + (++savepointSequence)
    database.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE')
    transactionDepth++
    try {
      const result = work()
      database.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT')
      return result
    } catch (error) {
      database.exec(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK')
      throw error
    } finally {
      transactionDepth--
    }
  }

  function isPromptAuditRecord(value: unknown): value is PromptAuditRecord {
    if (typeof value !== 'object' || value === null) return false
    const candidate = value as Record<string, unknown>
    return typeof candidate.id === 'string' && typeof candidate.inputHash === 'string' &&
      typeof candidate.createdAt === 'string' && typeof candidate.updatedAt === 'string'
  }

  function insertPromptAudit(input: PromptAuditRecord, promptRunId: string): PromptAuditRecord {
    const existing = database.prepare('SELECT * FROM prompt_audit_versions WHERE id = ?')
      .get(input.id) as Record<string, unknown> | undefined
    if (existing) return promptAuditFromRow(existing)
    database.prepare(`INSERT INTO prompt_audit_versions
      (id, input_hash, prompt_run_id, audit_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(input.id, input.inputHash, promptRunId, jsonValue(input), input.createdAt, input.updatedAt)
    return promptAuditFromRow(database.prepare('SELECT * FROM prompt_audit_versions WHERE id = ?')
      .get(input.id) as Record<string, unknown>)
  }

  function upsertPreference(input: UpsertDesignPreferenceInput, times: { createdAt: string; updatedAt: string }): DesignPreference {
    if (input.weight !== undefined && !Number.isFinite(input.weight)) throw new Error('weight must be finite')
    if (input.weightDelta !== undefined && !Number.isFinite(input.weightDelta)) throw new Error('weightDelta must be finite')
    const id = input.id ?? randomUUID()
    const existing = database.prepare('SELECT * FROM design_preferences WHERE scope = ? AND key = ? AND value = ?')
      .get(input.scope, input.key, input.value) as Record<string, unknown> | undefined
    if (existing) {
      const weight = input.weight ?? Number(existing.weight) + (input.weightDelta ?? 1)
      database.prepare('UPDATE design_preferences SET weight = ?, updated_at = ? WHERE scope = ? AND key = ? AND value = ?')
        .run(weight, times.updatedAt, input.scope, input.key, input.value)
    } else {
      database.prepare(`INSERT INTO design_preferences
        (id, scope, key, value, weight, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.scope, input.key, input.value,
          input.weight ?? input.weightDelta ?? 1, times.createdAt, times.updatedAt)
    }
    return preferenceFromRow(database.prepare('SELECT * FROM design_preferences WHERE scope = ? AND key = ? AND value = ?')
      .get(input.scope, input.key, input.value) as Record<string, unknown>)
  }

  function recordAppearance(input: RecordAppearanceInput): AppearanceLedgerEntry {
    const id = input.id ?? randomUUID()
    const times = timestamps(input)
    database.prepare(`INSERT OR IGNORE INTO appearance_ledger
      (id, product_id, direction_id, choice, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.productId, input.directionId, input.choice, input.reason, times.createdAt, times.updatedAt)
    return appearanceFromRow(database.prepare('SELECT * FROM appearance_ledger WHERE id = ?').get(id) as Record<string, unknown>)
  }

  function feedbackProductId(input: RecordStyleFeedbackInput): string {
    if (input.productId !== undefined) return input.productId
    const generation = database.prepare('SELECT product_id FROM generation_runs WHERE asset_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(input.assetId) as { product_id: string } | undefined
    return generation?.product_id ?? 'unattributed'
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
      ...(row.audit_json == null ? {} : { audit: parseJson<unknown>(String(row.audit_json)) }),
    }
  }

  function promptAuditFromRow(row: Record<string, unknown>): PromptAuditRecord {
    return parseJson<PromptAuditRecord>(String(row.audit_json))
  }

  function generationAttemptFromRow(row: Record<string, unknown>): GenerationAttemptRecord {
    return {
      id: String(row.id),
      productId: String(row.product_id),
      assetId: String(row.asset_id),
      providerId: String(row.provider_id),
      promptAuditId: row.prompt_audit_id == null ? undefined : String(row.prompt_audit_id),
      generationId: row.generation_id == null ? undefined : String(row.generation_id),
      attemptNumber: Number(row.attempt_number),
      status: row.status === 'failed' ? 'failed' : 'completed',
      usage: parseJson<GenerationRunRecord['usage']>(String(row.usage_json)),
      error: row.error_json == null ? undefined : parseJson<unknown>(String(row.error_json)),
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
      ...(row.direction_id == null ? {} : { directionId: String(row.direction_id) }),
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
          (id, input_hash, prompt_json, model, version, created_at, updated_at, audit_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.inputHash, jsonValue(input.prompt), input.model ?? null, input.version,
            times.createdAt, times.updatedAt, input.audit === undefined ? null : jsonValue(input.audit))
        const row = database.prepare('SELECT * FROM prompt_runs WHERE input_hash = ?').get(input.inputHash) as Record<string, unknown> | undefined
        if (!row) throw new Error('Failed to record prompt run')
        if (isPromptAuditRecord(input.audit)) {
          if (input.audit.inputHash !== input.inputHash) throw new Error('Prompt audit inputHash must match its prompt run: ' + input.audit.id)
          insertPromptAudit(input.audit, String(row.id))
        }
        return promptFromRow(row)
      })
    },
    getPromptRun(id) {
      const row = database.prepare('SELECT * FROM prompt_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined
      return row ? promptFromRow(row) : undefined
    },
    recordPromptAudit(input) {
      return transaction(() => {
        const promptRun = database.prepare('SELECT * FROM prompt_runs WHERE input_hash = ?')
          .get(input.inputHash) as Record<string, unknown> | undefined
        if (!promptRun) throw new Error('Prompt run must be recorded before its audit version: ' + input.id)
        return insertPromptAudit(input, String(promptRun.id))
      })
    },
    getPromptAudit(id) {
      const row = database.prepare('SELECT * FROM prompt_audit_versions WHERE id = ?').get(id) as Record<string, unknown> | undefined
      return row ? promptAuditFromRow(row) : undefined
    },
    listPromptAudits(inputHash) {
      const rows = inputHash === undefined
        ? database.prepare('SELECT * FROM prompt_audit_versions ORDER BY created_at ASC, id ASC').all()
        : database.prepare('SELECT * FROM prompt_audit_versions WHERE input_hash = ? ORDER BY created_at ASC, id ASC').all(inputHash)
      return (rows as Record<string, unknown>[]).map(promptAuditFromRow)
    },
    recordGenerationAttempt(input) {
      return transaction(() => {
        if (!Number.isInteger(input.attemptNumber) || input.attemptNumber < 1) {
          throw new Error('attemptNumber must be a positive integer')
        }
        const id = input.id ?? rawDeterministicId('generation_attempt', {
          productId: input.productId, assetId: input.assetId, providerId: input.providerId,
          promptAuditId: input.promptAuditId ?? null, generationId: input.generationId ?? null,
          attemptNumber: input.attemptNumber,
        })
        const times = timestamps(input)
        database.prepare(`INSERT OR IGNORE INTO generation_attempts
          (id, product_id, asset_id, provider_id, prompt_audit_id, generation_id, attempt_number, status, usage_json, error_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.productId, input.assetId, input.providerId, input.promptAuditId ?? null,
            input.generationId ?? null, input.attemptNumber, input.status, jsonValue(input.usage),
            input.error === undefined ? null : jsonValue(input.error), times.createdAt, times.updatedAt)
        return generationAttemptFromRow(database.prepare('SELECT * FROM generation_attempts WHERE id = ?')
          .get(id) as Record<string, unknown>)
      })
    },
    getGenerationAttempt(id) {
      const row = database.prepare('SELECT * FROM generation_attempts WHERE id = ?').get(id) as Record<string, unknown> | undefined
      return row ? generationAttemptFromRow(row) : undefined
    },
    recordGenerationRun(input) {
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        database.prepare(`INSERT INTO generation_runs
          (id, product_id, asset_id, provider_id, prompt_run_id, seed, status, usage_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET status = excluded.status, usage_json = excluded.usage_json, updated_at = excluded.updated_at`)
          .run(id, input.productId, input.assetId, input.providerId, input.promptRunId ?? null,
            input.seed ?? null, input.status, jsonValue(input.usage), times.createdAt, times.updatedAt)
        return generationFromRow(database.prepare('SELECT * FROM generation_runs WHERE id = ?').get(id) as Record<string, unknown>)
      })
    },
    upsertDesignPreference(input) {
      return transaction(() => upsertPreference(input, timestamps(input)))
    },
    recordAppearance(input) {
      return transaction(() => recordAppearance(input))
    },
    recordDirectionChoice(input, options) {
      return transaction(() => {
        const id = input.id ?? randomUUID()
        const times = timestamps(input)
        const inserted = database.prepare(`INSERT OR IGNORE INTO direction_choices
          (id, product_id, candidate_id, direction_id, selected, feedback, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.productId, input.candidateId, input.directionId ?? null, input.selected ? 1 : 0, input.feedback ?? null,
            times.createdAt, times.updatedAt).changes
        if (inserted > 0) {
          recordAppearance({
            id: rawDeterministicId('appearance', { source: 'direction_choice', id }),
            productId: input.productId,
            directionId: input.directionId ?? input.candidateId,
            choice: input.selected ? 'selected' : 'rejected',
            reason: input.feedback ?? (input.selected ? 'direction selected' : 'direction rejected'),
            createdAt: times.createdAt,
            updatedAt: times.updatedAt,
          })
          if (input.selected && options?.preferenceScope !== undefined) {
            upsertPreference({
              scope: options.preferenceScope,
              key: 'style_direction',
              value: input.directionId ?? input.candidateId,
              weightDelta: 1,
              createdAt: times.createdAt,
              updatedAt: times.updatedAt,
            }, times)
          }
        }
        return directionFromRow(database.prepare('SELECT * FROM direction_choices WHERE id = ?').get(id) as Record<string, unknown>)
      })
    },
    hasDirectionChoice(id) {
      return database.prepare('SELECT 1 FROM direction_choices WHERE id = ?').get(id) !== undefined
    },
    recordStyleFeedback(input) {
      return transaction(() => {
        const id = input.id ?? rawDeterministicId('style_feedback', {
          assetId: input.assetId, styleId: input.styleId, outcome: input.outcome,
          score: input.score ?? null, note: input.note ?? null, scope: input.scope ?? 'global',
        })
        const times = timestamps(input)
        const inserted = database.prepare(`INSERT OR IGNORE INTO style_feedback
          (id, asset_id, style_id, outcome, score, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.assetId, input.styleId, input.outcome, input.score ?? null, input.note ?? null,
            times.createdAt, times.updatedAt).changes
        if (inserted > 0) {
          upsertPreference({
            scope: input.scope ?? 'global',
            key: 'style_direction',
            value: input.styleId,
            weightDelta: feedbackWeight[input.outcome],
            createdAt: times.createdAt,
            updatedAt: times.updatedAt,
          }, times)
          recordAppearance({
            id: rawDeterministicId('appearance', { source: 'style_feedback', id }),
            productId: feedbackProductId(input),
            directionId: input.styleId,
            choice: feedbackAppearanceChoice[input.outcome],
            reason: input.note ?? input.outcome,
            createdAt: times.createdAt,
            updatedAt: times.updatedAt,
          })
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
