import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_TASK_SCHEMA_VERSION,
  PREVIOUS_AGENT_TASK_SCHEMA_VERSION,
  askUserOnce,
  createAgentTaskState,
  restoreAgentTaskState,
  submitUserAnswers,
  transitionAgentTask,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import {
  FileAgentTaskStateStore,
  MemoryAgentTaskStateAnchor,
  type AgentTaskStateAnchor,
  type AgentTaskStateAnchorRecord,
} from '../src/agent/taskStateStore.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { sha256 } from '../src/core/hash.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'

const now = '2026-12-02T08:00:00.000Z'
const migratedAt = '2026-12-02T09:00:00.000Z'
const storageKey = 'test-storage-key-with-at-least-32-chars'
const sourceDir = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-source-'))
const sourcePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
after(() => rmSync(sourceDir, { recursive: true, force: true }))

function image(id: string): AgentSourceImage {
  const path = join(sourceDir, id + '.png')
  writeFileSync(path, sourcePng)
  return { id, path, hash: sha256(sourcePng), width: 1, height: 1 }
}

async function taskFor(id: string): Promise<AgentTaskState> {
  return createAgentTaskState({ sourceImages: [image(id)], now, storageKey })
}

function grouped(state: AgentTaskState): AgentTaskState {
  const groups: ProductGroup[] = [{
    id: state.taskId + '-group',
    productId: 'product-1',
    sourceImageIds: state.sourceImages.map((source) => source.id),
    primaryImageId: state.sourceImages[0]!.id,
    status: 'grouped',
  }]
  return transitionAgentTask(state, { type: 'products-grouped', groups }, now, { storageKey })
}

function legacyCopy(state: AgentTaskState): Record<string, unknown> {
  const { productAnalyses: _productAnalyses, categoryProfile: _categoryProfile, stateSignature: _stateSignature, ...rest } = state
  const legacy = { ...rest, schemaVersion: 6 }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

function persistLegacy(directory: string, anchor: AgentTaskStateAnchor, legacy: Record<string, unknown>, schemaVersion: 6 | 7 = 6): AgentTaskStateAnchorRecord {
  const serialized = JSON.stringify(legacy, null, 2) + '\n'
  const record: AgentTaskStateAnchorRecord = {
    schemaVersion,
    taskId: String(legacy.taskId),
    revision: Number(legacy.revision),
    stateHash: sha256(serialized),
  }
  writeFileSync(join(directory, record.taskId + '.json'), serialized)
  writeFileSync(join(directory, record.taskId + '.head.json'), JSON.stringify(record, null, 2) + '\n')
  return record
}

function previousCopy(state: AgentTaskState): Record<string, unknown> {
  const { directionSampleEvidence: _directionSampleEvidence, stateSignature: _stateSignature, ...rest } = state
  const legacy = { ...rest, schemaVersion: PREVIOUS_AGENT_TASK_SCHEMA_VERSION }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

function analyzed(state: AgentTaskState): AgentTaskState {
  return transitionAgentTask(state, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: [{
      productId: 'product-1',
      sourceImages: state.sourceImages,
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + state.sourceImages[0]!.id], requiresUserConfirmation: false }],
      observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
    }],
  }, now, { storageKey })
}

async function seededPrevious(prefix: string, phase: 'intake' | 'analysis' | 'direction-sampling' | 'awaiting-user') {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v7-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  let state = await taskFor(prefix)
  if (phase !== 'intake') state = grouped(state)
  if (phase === 'direction-sampling') state = analyzed(state)
  if (phase === 'awaiting-user') {
    state = askUserOnce(state, [{
      id: 'question-1',
      code: 'product-identity',
      kind: 'product-identity',
      question: '请确认商品主体',
      required: true,
    }], now, { storageKey })
  }
  const legacy = previousCopy(state)
  const record = persistLegacy(directory, anchor, legacy, PREVIOUS_AGENT_TASK_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

async function seededLegacy(prefix: string, phase: 'intake' | 'analysis' | 'awaiting-user') {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  let state = await taskFor(prefix)
  if (phase !== 'intake') state = grouped(state)
  if (phase === 'awaiting-user') {
    state = askUserOnce(state, [{
      id: 'question-1',
      code: 'product-identity',
      kind: 'product-identity',
      question: '请确认商品主体',
      required: true,
    }], now, { storageKey })
  }
  const legacy = legacyCopy(state)
  const record = persistLegacy(directory, anchor, legacy)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

test('explicit v6 migration preserves pre-analysis phases and supports cold v8 restore', async (t) => {
  for (const phase of ['intake', 'analysis', 'awaiting-user'] as const) {
    const fixture = await seededLegacy(phase, phase)
    t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
    await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)
    await assert.rejects(() => restoreAgentTaskState(fixture.legacy, { storageKey, minimumRevision: 0 }))

    const migrated = await fixture.store.migrateV6Task(fixture.state.taskId, migratedAt)
    assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
    assert.equal(migrated.phase, phase)
    assert.equal(migrated.revision, fixture.record.revision + 1)
    assert.equal(migrated.previousStateHash, fixture.record.stateHash)
    assert.deepEqual(migrated.productAnalyses, [])
    assert.equal(migrated.categoryProfile, undefined)
    assert.equal(migrated.transitions.at(-1)?.event, 'schema-migrated-v6-to-v8')
    assert.equal(migrated.transitions.at(-1)?.at, migratedAt)
    assert.equal(Object.isFrozen(migrated), true)
    assert.equal(Object.isFrozen(migrated.sourceImages), true)

    const coldStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
    assert.equal((await coldStore.load(fixture.state.taskId)).revision, migrated.revision)
    assert.equal((await coldStore.migrateV6Task(fixture.state.taskId, migratedAt)).revision, migrated.revision)
    assert.throws(() => transitionAgentTask(migrated, { type: 'schema-migrated-v6-to-v8' } as never, migratedAt, { storageKey }), /explicit legacy migration API/)

    const resumed = phase === 'awaiting-user'
      ? submitUserAnswers(migrated, { 'question-1': '已确认' }, migratedAt, { storageKey })
      : migrated
    if (resumed !== migrated) await coldStore.save(resumed)
    const failed = transitionAgentTask(resumed, { type: 'failed', code: 'test', message: 'continue v8' }, migratedAt, { storageKey })
    await coldStore.save(failed)
    assert.equal((await coldStore.load(fixture.state.taskId)).revision, failed.revision)
  }
})

test('v6 migration rejects states that already completed product analysis', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-post-analysis-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = grouped(await taskFor('post-analysis'))
  const analyzed = transitionAgentTask(state, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: [{
      productId: 'product-1',
      sourceImages: state.sourceImages,
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + state.sourceImages[0]!.id], requiresUserConfirmation: false }],
      observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
    }],
  }, now, { storageKey })
  const legacy = legacyCopy(analyzed)
  const record = persistLegacy(directory, anchor, legacy)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV6Task(record.taskId, migratedAt), /Only pre-analysis/)
  assert.equal((await anchor.get(record.taskId))?.schemaVersion, 6)
})

test('v6 migration rejects invalid signatures, wrong keys, and missing trusted anchors', async (t) => {
  const tampered = await seededLegacy('tampered', 'analysis')
  const wrongKey = await seededLegacy('wrong-key', 'intake')
  t.after(() => rmSync(tampered.directory, { recursive: true, force: true }))
  t.after(() => rmSync(wrongKey.directory, { recursive: true, force: true }))
  tampered.legacy.phase = 'direction-sampling'
  const tamperedAnchor = new MemoryAgentTaskStateAnchor()
  const tamperedRecord = persistLegacy(tampered.directory, tamperedAnchor, tampered.legacy)
  await tamperedAnchor.advance(tamperedRecord.taskId, tamperedRecord)
  const tamperedStore = new FileAgentTaskStateStore({ directory: tampered.directory, storageKey, anchor: tamperedAnchor })
  await assert.rejects(() => tamperedStore.migrateV6Task(tamperedRecord.taskId, migratedAt), /signature is invalid/)

  const otherKey = 'different-storage-key-with-at-least-32-chars'
  const wrongKeyStore = new FileAgentTaskStateStore({ directory: wrongKey.directory, storageKey: otherKey, anchor: wrongKey.anchor })
  await assert.rejects(() => wrongKeyStore.migrateV6Task(wrongKey.state.taskId, migratedAt), /signature is invalid/)

  const noAnchorDir = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-no-anchor-'))
  t.after(() => rmSync(noAnchorDir, { recursive: true, force: true }))
  const noAnchorLegacy = legacyCopy(await taskFor('no-anchor'))
  persistLegacy(noAnchorDir, new MemoryAgentTaskStateAnchor(), noAnchorLegacy)
  const noAnchorStore = new FileAgentTaskStateStore({ directory: noAnchorDir, storageKey, anchor: new MemoryAgentTaskStateAnchor() })
  await assert.rejects(() => noAnchorStore.migrateV6Task(String(noAnchorLegacy.taskId), migratedAt), /No trusted high-water anchor/)
})

test('v6 pending intents fail closed without being silently migrated or discarded', async (t) => {
  const fixture = await seededLegacy('pending', 'analysis')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const serializedState = JSON.stringify(fixture.legacy, null, 2) + '\n'
  const payload = {
    schemaVersion: 6,
    taskId: fixture.state.taskId,
    revision: fixture.record.revision + 1,
    stateHash: sha256(serializedState),
    baseRevision: fixture.record.revision,
    baseStateHash: fixture.record.stateHash,
    serializedState,
  }
  const intentPath = join(fixture.directory, fixture.state.taskId + '.intent.json')
  writeFileSync(intentPath, JSON.stringify({ ...payload, signature: signCanonicalPayload(payload, storageKey) }))
  await assert.rejects(() => fixture.store.migrateV6Task(fixture.state.taskId, migratedAt), /no pending intent/)
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /Pending legacy agent task intent/)
  assert.equal(existsSync(intentPath), true)
})

test('a crashed v6 migration recovers its signed v8 intent on the next load', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-crash-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const memory = new MemoryAgentTaskStateAnchor()
  let failed = false
  const anchor: AgentTaskStateAnchor = {
    get: (taskId) => memory.get(taskId),
    advance: async (taskId, record) => {
      if (record.schemaVersion === AGENT_TASK_SCHEMA_VERSION && !failed) {
        failed = true
        throw new Error('simulated anchor advance failure')
      }
      await memory.advance(taskId, record)
    },
  }
  const state = grouped(await taskFor('crash'))
  const legacy = legacyCopy(state)
  const record = persistLegacy(directory, anchor, legacy)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV6Task(record.taskId, migratedAt), /simulated anchor advance failure/)
  assert.equal(existsSync(join(directory, record.taskId + '.intent.json')), true)
  assert.equal((await anchor.get(record.taskId))?.schemaVersion, 6)

  const recovered = await store.load(record.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, record.revision + 1)
  assert.equal(recovered.previousStateHash, record.stateHash)
  assert.equal(existsSync(join(directory, record.taskId + '.intent.json')), false)
  assert.equal(readFileSync(join(directory, record.taskId + '.json'), 'utf8'), JSON.stringify(recovered, null, 2) + '\n')
})

test('explicit v7 migration preserves pre-sample phases and cold restores as v8', async (t) => {
  for (const phase of ['intake', 'analysis', 'direction-sampling', 'awaiting-user'] as const) {
    const fixture = await seededPrevious('migrate-' + phase, phase)
    t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
    await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)
    await assert.rejects(() => restoreAgentTaskState(fixture.legacy, { storageKey, minimumRevision: 0 }))

    const migrated = await fixture.store.migrateV7Task(fixture.state.taskId, migratedAt)
    assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
    assert.equal(migrated.phase, phase)
    assert.equal(migrated.revision, fixture.record.revision + 1)
    assert.equal(migrated.previousStateHash, fixture.record.stateHash)
    assert.deepEqual(migrated.directionSampleEvidence, {})
    assert.equal(migrated.transitions.at(-1)?.event, 'schema-migrated-v7-to-v8')
    assert.equal(migrated.transitions.at(-1)?.at, migratedAt)
    assert.equal(Object.isFrozen(migrated), true)

    const coldStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
    assert.equal((await coldStore.load(fixture.state.taskId)).revision, migrated.revision)
    assert.equal((await coldStore.migrateV7Task(fixture.state.taskId, migratedAt)).revision, migrated.revision)
    assert.throws(() => transitionAgentTask(migrated, { type: 'schema-migrated-v7-to-v8' } as never, migratedAt, { storageKey }), /explicit legacy migration API/)

    const resumed = phase === 'awaiting-user'
      ? submitUserAnswers(migrated, { 'question-1': '已确认' }, migratedAt, { storageKey })
      : migrated
    if (resumed !== migrated) await coldStore.save(resumed)
    const failed = transitionAgentTask(resumed, { type: 'failed', code: 'test', message: 'continue v8' }, migratedAt, { storageKey })
    await coldStore.save(failed)
    assert.equal((await coldStore.load(fixture.state.taskId)).revision, failed.revision)
  }
})

test('v7 migration rejects states with direction candidates or sample decisions', async (t) => {
  const fixture = await seededPrevious('candidates', 'direction-sampling')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const analysis = fixture.state.productAnalyses[0]!
  const candidates = buildDirectionCandidates(analysis, fixture.state.categoryProfile!).candidates
  const legacy = previousCopy({ ...fixture.state, directionCandidates: { 'product-1': candidates } })
  const anchor = new MemoryAgentTaskStateAnchor()
  const record = persistLegacy(fixture.directory, anchor, legacy, PREVIOUS_AGENT_TASK_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV7Task(record.taskId, migratedAt), /without direction sample decisions/)
  assert.equal((await anchor.get(record.taskId))?.schemaVersion, PREVIOUS_AGENT_TASK_SCHEMA_VERSION)
})

test('a crashed v7 migration recovers its signed v8 intent on the next load', async (t) => {
  const fixture = await seededPrevious('crash', 'analysis')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const memory = fixture.anchor
  let failed = false
  const anchor: AgentTaskStateAnchor = {
    get: (taskId) => memory.get(taskId),
    advance: async (taskId, record) => {
      if (record.schemaVersion === AGENT_TASK_SCHEMA_VERSION && !failed) {
        failed = true
        throw new Error('simulated v7 migration anchor advance failure')
      }
      await memory.advance(taskId, record)
    },
  }
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV7Task(fixture.state.taskId, migratedAt), /simulated v7 migration anchor advance failure/)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), true)
  assert.equal((await anchor.get(fixture.state.taskId))?.schemaVersion, PREVIOUS_AGENT_TASK_SCHEMA_VERSION)

  const recovered = await store.load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision + 1)
  assert.equal(recovered.previousStateHash, fixture.record.stateHash)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), false)
})

test('v6 migration fails closed when ownership is lost after writing its intent', async (t) => {
  const fixture = await seededLegacy('migration-owner', 'analysis')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const legacySerialized = JSON.stringify(fixture.legacy, null, 2) + '\n'
  class LoseMigrationOwnershipStore extends FileAgentTaskStateStore {
    protected override onCommitFileWritten(path: string): void {
      if (path.endsWith('.intent.json')) this.invalidateActiveLease()
    }
  }
  const store = new LoseMigrationOwnershipStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
  await assert.rejects(() => store.migrateV6Task(fixture.state.taskId, migratedAt), /ownership was lost/)
  assert.equal((await fixture.anchor.get(fixture.state.taskId))?.schemaVersion, 6)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), true)
  assert.equal(readFileSync(join(fixture.directory, fixture.state.taskId + '.json'), 'utf8'), legacySerialized)
  assert.equal(readFileSync(join(fixture.directory, fixture.state.taskId + '.head.json'), 'utf8'), JSON.stringify(fixture.record, null, 2) + '\n')
})

test('intent recovery fails closed when ownership is lost after writing its head', async (t) => {
  const fixture = await seededLegacy('recovery-owner', 'analysis')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const memory = fixture.anchor
  let failed = false
  const anchor: AgentTaskStateAnchor = {
    get: (taskId) => memory.get(taskId),
    advance: async (taskId, record) => {
      if (record.schemaVersion === AGENT_TASK_SCHEMA_VERSION && !failed) {
        failed = true
        throw new Error('simulated recovery anchor advance failure')
      }
      await memory.advance(taskId, record)
    },
  }
  const migrationStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => migrationStore.migrateV6Task(fixture.state.taskId, migratedAt), /simulated recovery anchor advance failure/)
  const intent = join(fixture.directory, fixture.state.taskId + '.intent.json')
  assert.equal(existsSync(intent), true)

  class LoseRecoveryOwnershipStore extends FileAgentTaskStateStore {
    protected override onCommitFileWritten(path: string): void {
      if (path.endsWith('.head.json')) this.invalidateActiveLease()
    }
  }
  const recoveryStore = new LoseRecoveryOwnershipStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => recoveryStore.load(fixture.state.taskId), /ownership was lost/)
  assert.equal((await anchor.get(fixture.state.taskId))?.schemaVersion, 6)
  assert.equal(existsSync(intent), true)

  const recovered = await new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor }).load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision + 1)
  assert.equal(recovered.previousStateHash, fixture.record.stateHash)
  assert.equal(existsSync(intent), false)
})
