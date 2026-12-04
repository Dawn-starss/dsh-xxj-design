import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { createAgentTaskState, transitionAgentTask, type AgentSourceImage, type AgentTaskState, type BlockingQuestion, type ProductGroup } from '../src/agent/interaction.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { createAgentQuestionTools } from '../src/tools/agentQuestions.ts'

const now = '2026-12-03T00:00:00.000Z'
const storageKey = 'agent-question-test-storage-key-at-least-32-chars'
const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-questions-'))
const sourcePng = await sharp({ create: { width: 24, height: 24, channels: 3, background: '#c8a97e' } }).png().toBuffer()
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

async function analysisState(): Promise<AgentTaskState> {
  const path = join(fixtureDir, 'source.png')
  writeFileSync(path, sourcePng)
  const source: AgentSourceImage = { id: 'source-1', path, hash: sha256(sourcePng), width: 24, height: 24 }
  const group: ProductGroup = { id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  return transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
}

async function persist(state: AgentTaskState, directory: string, anchor: MemoryAgentTaskStateAnchor): Promise<FileAgentTaskStateStore> {
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  const initial = await createAgentTaskState({ sourceImages: state.sourceImages, now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: state.groups }, now, { storageKey })
  const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: state.categoryProfile!, productAnalyses: state.productAnalyses }, now, { storageKey })
  await store.save(initial)
  await store.save(grouped)
  await store.save(analyzed)
  return store
}

const questions: BlockingQuestion[] = [
  { id: 'material', productId: 'product-1', code: 'material', kind: 'product-fact', question: '请确认材质', required: true, choices: ['银', '不锈钢'] },
  { id: 'note', productId: 'product-1', code: 'note', kind: 'other', question: '补充说明', required: false },
]

test('question tools aggregate once, validate answers and resume without reanalysis', async (t) => {
  const state = await analysisState()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'state')
  const store = await persist(state, directory, anchor)
  const tools = createAgentQuestionTools({ stateDirectory: directory, storageKey, anchor, now: () => now })
  await assert.rejects(tools.askAgentUserOnce.execute({ taskId: state.taskId, expectedRevision: state.revision, questions, resumePhase: 'analysis' } as never), /Unrecognized key|strict/i)
  await assert.rejects(tools.askAgentUserOnce.execute({ taskId: state.taskId, expectedRevision: state.revision - 1, questions }), /revision conflict/)
  const asked = await tools.askAgentUserOnce.execute({ taskId: state.taskId, expectedRevision: state.revision, questions })
  assert.equal(asked.phase, 'awaiting-user')
  assert.equal(asked.nextAction, 'wait-for-user-answers')
  assert.deepEqual(asked.blockingQuestions, questions)
  await assert.rejects(tools.askAgentUserOnce.execute({ taskId: state.taskId, expectedRevision: asked.revision, questions }), /aggregated into one user request/)
  await assert.rejects(tools.submitAgentUserAnswers.execute({ taskId: state.taskId, expectedRevision: asked.revision, answers: {} }), /required blocking question was not answered/)
  await assert.rejects(tools.submitAgentUserAnswers.execute({ taskId: state.taskId, expectedRevision: asked.revision, answers: { material: '铜' } }), /not an allowed choice/)
  await assert.rejects(tools.submitAgentUserAnswers.execute({ taskId: state.taskId, expectedRevision: asked.revision, answers: { material: '银', unknown: 'x' } }), /unknown blocking question/)
  const answered = await tools.submitAgentUserAnswers.execute({ taskId: state.taskId, expectedRevision: asked.revision, answers: { material: '银' } })
  assert.equal(answered.phase, 'direction-sampling')
  assert.equal(answered.nextAction, 'generate-three-real-direction-samples')
  assert.deepEqual(answered.answers, { material: '银' })
  assert.deepEqual(answered.blockingQuestions, [])
  const cold = await new FileAgentTaskStateStore({ directory, storageKey, anchor }).load(state.taskId)
  assert.equal(cold.revision, answered.revision)
  assert.deepEqual(cold.productAnalyses, state.productAnalyses)
  assert.deepEqual(cold.answers, { material: '银' })
  assert.equal(cold.resumePhase, undefined)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})
