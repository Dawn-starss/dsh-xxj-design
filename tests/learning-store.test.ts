import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { LearningEvent, StructuredPrompt } from '../src/core/types.js'
import { openLearningStore, type LearningStore } from '../src/learning/store.js'

function withStore(run: (store: LearningStore, dataDir: string) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-learning-'))
  const store = openLearningStore({ dataDir })
  try { run(store, dataDir) } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

const prompt: StructuredPrompt = {
  positivePrompt: '珍珠发夹，柔光', negativePrompt: '变形，模糊',
  subjectLocks: ['保留原图发夹'], sceneBrief: '简洁背景', lightingBrief: '柔光',
  compositionBrief: '居中', colorBrief: '奶油白', controlHints: ['保持结构'],
  textExclusion: ['文字'], uncertaintyFlags: [], workflowRoute: 'comfyui-img2img',
  confidence: 0.9, reasoningSummary: '商品事实优先',
}

const generation = {
  productId: 'p1', assetId: 'a1', providerId: 'mock', promptRunId: 'prompt-1',
  seed: 42, status: 'completed' as const,
  usage: { attempts: 1, successes: 1, cloudCalls: 0 },
}

test('migrations apply once across repeated opens', () => withStore((store, dataDir) => {
  const path = store.databasePath
  const reopened = openLearningStore({ dataDir })
  try {
    const db = new DatabaseSync(path)
    try {
      const migrations = db.prepare('SELECT version, COUNT(*) AS count FROM schema_migrations GROUP BY version').all()
      assert.deepEqual(migrations.map(row => ({ ...row })), [{ version: 1, count: 1 }, { version: 2, count: 1 }])
      assert.equal(reopened.getLearningSummary().promptRuns, 0)
    } finally { db.close() }
  } finally { reopened.close() }
}))

test('prompt runs are idempotent by input hash and stable IDs are generated', () => withStore(store => {
  const first = store.recordPromptRun({ inputHash: 'hash-1', prompt, model: 'mock', version: 'v1' })
  assert.ok(first.id)
  const duplicate = store.recordPromptRun({ id: 'other-id', inputHash: 'hash-1', prompt, version: 'v2' })
  assert.deepEqual(duplicate, first)
  assert.equal(store.getLearningSummary().promptRuns, 1)
}))

test('generation runs are idempotent by id', () => withStore(store => {
  const first = store.recordGenerationRun({ id: 'generation-1', ...generation })
  const duplicate = store.recordGenerationRun({ id: 'generation-1', ...generation, status: 'failed', seed: 99 })
  assert.deepEqual(duplicate, first)
  assert.equal(store.getLearningSummary().generationRuns, 1)
}))

test('feedback updates weights only once and duplicate feedback is idempotent', () => withStore(store => {
  const input = { id: 'feedback-1', assetId: 'a1', styleId: 'minimal', outcome: 'accepted' as const }
  const first = store.recordStyleFeedback(input)
  assert.deepEqual(store.recordStyleFeedback({ ...input, outcome: 'rejected' }), first)
  assert.equal(store.getStylePlanningContext().preferredStyleDirectionId, 'minimal')
  store.recordStyleFeedback({ id: 'feedback-2', assetId: 'a2', styleId: 'minimal', outcome: 'needs-work' })
  store.recordStyleFeedback({ id: 'feedback-3', assetId: 'a3', styleId: 'minimal', outcome: 'rejected' })
  store.recordStyleFeedback({ id: 'feedback-4', assetId: 'a4', styleId: 'minimal', outcome: 'accepted' })
  const pref = store.upsertDesignPreference({ scope: 'global', key: 'style_direction', value: 'minimal', weight: 1 })
  assert.equal(pref.weight, 1)
  const planning = store.getStylePlanningContext()
  assert.equal(planning.preferredStyleDirectionId, 'minimal')
  assert.equal(planning.reasons.length, 1)
  assert.match(planning.reasons[0] ?? '', /净权重/)
  assert.equal(store.getLearningSummary().styleFeedback, 4)
}))

test('feedback for one style does not overwrite another style weight', () => withStore(store => {
  store.recordStyleFeedback({ id: 'mix-a1', assetId: 'a1', styleId: 'minimal', outcome: 'accepted' })
  store.recordStyleFeedback({ id: 'mix-a2', assetId: 'a2', styleId: 'minimal', outcome: 'accepted' })
  store.recordStyleFeedback({ id: 'mix-b1', assetId: 'b1', styleId: 'warm', outcome: 'accepted' })
  store.recordStyleFeedback({ id: 'mix-b2', assetId: 'b2', styleId: 'warm', outcome: 'rejected' })
  assert.equal(store.getLearningSummary().preferences, 2)
  assert.equal(store.getStylePlanningContext().preferredStyleDirectionId, 'minimal')
}))

test('negative feedback yields no preferred direction and category scope has priority', () => withStore(store => {
  store.recordStyleFeedback({ id: 'f1', assetId: 'a1', styleId: 'bad', outcome: 'rejected' })
  assert.deepEqual(store.getStylePlanningContext(), { reasons: [] })
  store.recordStyleFeedback({ id: 'f2', assetId: 'a2', styleId: 'global-style', outcome: 'accepted' })
  store.recordStyleFeedback({ id: 'f2b', assetId: 'a2b', styleId: 'global-style', outcome: 'accepted' })
  assert.equal(store.getStylePlanningContext('earrings').preferredStyleDirectionId, 'global-style')
  store.recordStyleFeedback({ id: 'f3', assetId: 'a3', styleId: 'earring-style', outcome: 'accepted', scope: 'category:earrings' })
  store.recordStyleFeedback({ id: 'f4', assetId: 'a4', styleId: 'earring-style', outcome: 'accepted', scope: 'category:earrings' })
  assert.equal(store.getStylePlanningContext('earrings').preferredStyleDirectionId, 'earring-style')
  assert.equal(store.getStylePlanningContext('hairpins').preferredStyleDirectionId, 'global-style')
}))

test('preferences keep independent weights per value; direction choices do not alter preferences', () => withStore(store => {
  const created = store.upsertDesignPreference({ scope: 'global', key: 'style_direction', value: 'a', weightDelta: 2 })
  assert.equal(created.weight, 2)
  const updated = store.upsertDesignPreference({ scope: 'global', key: 'style_direction', value: 'a', weightDelta: 1 })
  assert.equal(updated.id, created.id)
  assert.equal(updated.weight, 3)
  const other = store.upsertDesignPreference({ scope: 'global', key: 'style_direction', value: 'b', weightDelta: 1 })
  assert.notEqual(other.id, created.id)
  assert.equal(other.weight, 1)
  assert.equal(store.getLearningSummary().preferences, 2)
  assert.equal(store.getStylePlanningContext().preferredStyleDirectionId, 'a')
  const absolute = store.upsertDesignPreference({ scope: 'global', key: 'style_direction', value: 'b', weight: -1 })
  assert.equal(absolute.weight, -1)
  assert.equal(store.getStylePlanningContext().preferredStyleDirectionId, 'a')
  store.recordDirectionChoice({ id: 'd1', productId: 'p1', candidateId: 'b', selected: true, feedback: 'good' })
  assert.equal(store.getStylePlanningContext().preferredStyleDirectionId, 'a')
}))

test('summary counts every business table and all record APIs are idempotent', () => withStore((store, dataDir) => {
  store.recordPromptRun({ id: 'prompt-1', inputHash: 'hash-1', prompt, version: 'v1' })
  store.recordGenerationRun({ id: 'generation-1', ...generation })
  store.upsertDesignPreference({ scope: 'global', key: 'style_direction', value: 'a', weight: 1 })
  const appearance = { id: 'appearance-1', productId: 'p1', directionId: 'd', choice: 'selected' as const, reason: 'match' }
  store.recordAppearance(appearance)
  store.recordAppearance({ ...appearance, reason: 'changed' })
  const choice = { id: 'choice-1', productId: 'p1', candidateId: 'd', selected: true }
  store.recordDirectionChoice(choice)
  store.recordDirectionChoice({ ...choice, selected: false })
  const feedback = { id: 'feedback-1', assetId: 'a1', styleId: 'a', outcome: 'accepted' as const }
  store.recordStyleFeedback(feedback)
  store.recordStyleFeedback(feedback)
  const event: LearningEvent = { id: 'event-1', productId: 'p1', eventType: 'edit', payload: { title: 'new' }, createdAt: new Date().toISOString() }
  store.recordLearningEvent(event)
  store.recordLearningEvent({ ...event, payload: { title: 'changed' } })
  assert.deepEqual(store.getLearningSummary(), {
    databasePath: join(dataDir, 'product-designer.sqlite'),
    promptRuns: 1, generationRuns: 1, preferences: 1, appearanceEntries: 1,
    directionChoices: 1, styleFeedback: 1, events: 1,
  })
}))
