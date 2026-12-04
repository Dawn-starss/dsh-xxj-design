import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { AGENT_TASK_SCHEMA_VERSION, createAgentTaskState } from '../src/agent/interaction.ts'
import { FileAgentTaskStateAnchor } from '../src/agent/fileAgentTaskStateAnchor.ts'
import { FileAgentTaskStateStore, type AgentTaskStateAnchorRecord } from '../src/agent/taskStateStore.ts'
import { sha256 } from '../src/core/hash.ts'
import sharp from 'sharp'

const directory = mkdtempSync(join(tmpdir(), 'dsh-file-anchor-'))
const anchors: FileAgentTaskStateAnchor[] = []
after(() => {
  for (const anchor of anchors.reverse()) anchor.close()
  rmSync(directory, { recursive: true, force: true })
})
const taskId = 'agent_task_' + 'a'.repeat(24)
const storageKey = 'file-anchor-test-storage-key-at-least-32-chars'
const now = '2026-12-03T00:00:00.000Z'
const record = (revision: number, stateHash = sha256('state-' + revision)) => ({ schemaVersion: AGENT_TASK_SCHEMA_VERSION, taskId, revision, stateHash })
const execFileAsync = promisify(execFile)

type Lease = { token: string; fence: number; commitInProgress: boolean }
type LockProbe = {
  withLock<T>(taskId: string, operation: (assertOwnership: () => Promise<void>, lease: Lease) => Promise<T>): Promise<T>
  acquireLease(taskId: string): Promise<Lease>
  assertLease(taskId: string, lease: Lease): void
  releaseLease(taskId: string, lease: Lease): void
  commitAdvance(taskId: string, record: AgentTaskStateAnchorRecord, lease: Lease): Promise<void>
}
type CommitProbe = LockProbe & { commit(database: DatabaseSync): void }
type TransactionProbe = CommitProbe & { beginImmediate(database: DatabaseSync, onAcquired: () => void): void }

function makeAnchor(options: ConstructorParameters<typeof FileAgentTaskStateAnchor>[0]): FileAgentTaskStateAnchor {
  const anchor = new FileAgentTaskStateAnchor(options)
  anchors.push(anchor)
  return anchor
}

function probe(anchor: FileAgentTaskStateAnchor): LockProbe {
  return anchor as unknown as LockProbe
}

test('file anchor persists high-water records across instances and is idempotent', async () => {
  const root = join(directory, 'persist')
  const first = makeAnchor({ directory: root })
  await first.advance(taskId, record(0))
  await first.advance(taskId, record(1))
  await first.advance(taskId, record(1))
  const cold = makeAnchor({ directory: root })
  assert.deepEqual(await cold.get(taskId), record(1))
  await assert.rejects(cold.advance(taskId, record(0)), /monotonically/)
  await assert.rejects(cold.advance(taskId, record(1, sha256('different'))), /different content/)
  await assert.rejects(cold.advance(taskId, record(3)), /revision|advance/i)
})

test('file anchor rejects invalid identities and corrupt records without silent recovery', async () => {
  const root = join(directory, 'corrupt')
  const anchor = makeAnchor({ directory: root })
  await assert.rejects(anchor.get('../escape'), /Invalid agent task ID/)
  await assert.rejects(anchor.advance(taskId, record(1)), /bootstrap/)
  await anchor.advance(taskId, record(0))
  const path = join(root, taskId + '.anchor.json')
  writeFileSync(path, '{not-json')
  await assert.rejects(anchor.get(taskId), /corrupt/)
})

test('file anchor serializes concurrent instances', async () => {
  const root = join(directory, 'concurrent')
  const one = makeAnchor({ directory: root, lockTimeoutMs: 5_000, lockStaleMs: 5_000, lockHeartbeatMs: 100, lockPollMs: 2 })
  const two = makeAnchor({ directory: root, lockTimeoutMs: 5_000, lockStaleMs: 5_000, lockHeartbeatMs: 100, lockPollMs: 2 })
  await Promise.all([one.advance(taskId, record(0)), two.advance(taskId, record(0))])
  assert.deepEqual(await two.get(taskId), record(0))
})

test('file anchor recovers a stale live-PID lease without deleting the replacement', async () => {
  const root = join(directory, 'stale-live-pid')
  const one = makeAnchor({ directory: root, lockTimeoutMs: 2_000, lockStaleMs: 40, lockHeartbeatMs: 5, lockPollMs: 2 })
  const two = makeAnchor({ directory: root, lockTimeoutMs: 2_000, lockStaleMs: 40, lockHeartbeatMs: 5, lockPollMs: 2 })
  const staleLease = await probe(one).acquireLease(taskId)
  await delay(70)
  await two.advance(taskId, record(0))
  probe(one).releaseLease(taskId, staleLease)
  assert.deepEqual(await one.get(taskId), record(0))
})

test('file anchor fences a replaced owner before commit and preserves the replacement lease', async () => {
  const root = join(directory, 'fencing')
  const one = makeAnchor({ directory: root, lockTimeoutMs: 2_000, lockStaleMs: 40, lockHeartbeatMs: 5, lockPollMs: 2 })
  const two = makeAnchor({ directory: root, lockTimeoutMs: 2_000, lockStaleMs: 40, lockHeartbeatMs: 5, lockPollMs: 2 })
  const oldLease = await probe(one).acquireLease(taskId)
  await delay(70)
  const newLease = await probe(two).acquireLease(taskId)
  assert.ok(newLease.fence > oldLease.fence)

  await assert.rejects(probe(one).commitAdvance(taskId, record(0), oldLease), /ownership was lost/)
  assert.equal(await one.get(taskId), undefined)
  probe(one).releaseLease(taskId, oldLease)
  probe(two).assertLease(taskId, newLease)
  await probe(two).commitAdvance(taskId, record(0), newLease)
  probe(two).releaseLease(taskId, newLease)
  assert.deepEqual(await one.get(taskId), record(0))
})

test('file anchor heartbeat keeps a live lease from being stolen', async () => {
  const root = join(directory, 'heartbeat-live')
  const one = makeAnchor({ directory: root, lockStaleMs: 120, lockHeartbeatMs: 20, lockPollMs: 5, lockTimeoutMs: 3_000 })
  const two = makeAnchor({ directory: root, lockStaleMs: 120, lockHeartbeatMs: 20, lockPollMs: 5, lockTimeoutMs: 3_000 })
  let entered!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  const holding = probe(one).withLock(taskId, async (assertOwnership) => {
    entered()
    await delay(360)
    await assertOwnership()
    return 'held'
  })
  await ready
  await two.advance(taskId, record(0))
  assert.equal(await holding, 'held')
  assert.deepEqual(await one.get(taskId), record(0))
})

test('file anchor rejects legacy filesystem locks instead of mixing lock protocols', async () => {
  const root = join(directory, 'legacy-lock')
  mkdirSync(join(root, taskId + '.anchor.lock'), { recursive: true })
  const anchor = makeAnchor({ directory: root, lockTimeoutMs: 100 })
  await assert.rejects(anchor.advance(taskId, record(0)), /Legacy filesystem/)
})

async function killReadyChild(script: string): Promise<void> {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for lock fixture child')), 5_000)
    child.stdout!.once('data', () => { clearTimeout(timeout); resolve() })
    child.once('error', (error) => { clearTimeout(timeout); reject(error) })
    child.once('exit', (code) => { clearTimeout(timeout); reject(new Error('Lock fixture child exited early: ' + code)) })
  })
  child.kill('SIGKILL')
  await once(child, 'exit')
}

test('file anchor recovers after a real child dies with an unreleased transactional lease', async () => {
  const root = join(directory, 'killed-lease')
  mkdirSync(root, { recursive: true })
  const moduleUrl = new URL('../src/agent/fileAgentTaskStateAnchor.ts', import.meta.url).href
  const script = [
    'import { FileAgentTaskStateAnchor } from ' + JSON.stringify(moduleUrl),
    'const anchor = new FileAgentTaskStateAnchor({ directory: ' + JSON.stringify(root) + ', lockStaleMs: 40, lockHeartbeatMs: 5 })',
    'await anchor.acquireLease(' + JSON.stringify(taskId) + ')',
    'console.log("ready")',
    'setInterval(() => {}, 1000)',
  ].join(';')
  await killReadyChild(script)
  const anchor = makeAnchor({ directory: root, lockTimeoutMs: 2_000, lockStaleMs: 40, lockHeartbeatMs: 5, lockPollMs: 2 })
  await anchor.advance(taskId, record(0))
  assert.deepEqual(await anchor.get(taskId), record(0))
})

test('file anchor serializes independent Node processes', async () => {
  const root = join(directory, 'processes')
  mkdirSync(root, { recursive: true })
  const moduleUrl = new URL('../src/agent/fileAgentTaskStateAnchor.ts', import.meta.url).href
  const stateHash = sha256('same-process-record')
  const script = [
    'import { FileAgentTaskStateAnchor } from ' + JSON.stringify(moduleUrl),
    'const anchor = new FileAgentTaskStateAnchor({ directory: ' + JSON.stringify(root) + ', lockTimeoutMs: 5000 })',
    'await anchor.advance(' + JSON.stringify(taskId) + ', ' + JSON.stringify(record(0, stateHash)) + ')',
  ].join(';')
  await Promise.all(Array.from({ length: 4 }, () => execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
  })))
  const cold = makeAnchor({ directory: root })
  assert.deepEqual(await cold.get(taskId), record(0, stateHash))
})

test('file state store cold-loads through a new durable anchor instance', async () => {
  const root = join(directory, 'store')
  const anchor = makeAnchor({ directory: join(root, 'anchor') })
  const store = new FileAgentTaskStateStore({ directory: join(root, 'state'), storageKey, anchor })
  mkdirSync(root, { recursive: true })
  const sourcePath = join(root, 'source.png')
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
  writeFileSync(sourcePath, bytes)
  const state = await createAgentTaskState({ sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(bytes), width: 16, height: 16 }], now, storageKey })
  await store.save(state)
  const coldAnchor = makeAnchor({ directory: join(root, 'anchor') })
  const coldStore = new FileAgentTaskStateStore({ directory: join(root, 'state'), storageKey, anchor: coldAnchor })
  const restored = await coldStore.load(state.taskId)
  assert.equal(restored.taskId, state.taskId)
  assert.equal(restored.revision, 0)
  assert.equal(restored.stateSignature, state.stateSignature)
  assert.equal(readFileSync(join(root, 'anchor', state.taskId + '.anchor.json'), 'utf8').includes(state.taskId), true)
})

test('file anchor serializes different task IDs on one instance', async () => {
  const root = join(directory, 'same-instance-tasks')
  const anchor = makeAnchor({ directory: root, lockTimeoutMs: 2_000, lockStaleMs: 5_000, lockHeartbeatMs: 100, lockPollMs: 2 })
  const otherTaskId = 'agent_task_' + 'b'.repeat(24)
  await Promise.all([
    anchor.advance(taskId, record(0)),
    anchor.advance(otherTaskId, { ...record(0), taskId: otherTaskId }),
  ])
  assert.deepEqual(await anchor.get(taskId), record(0))
  assert.deepEqual(await anchor.get(otherTaskId), { ...record(0), taskId: otherTaskId })
})

test('file anchor cold-loads JSON high-water state when SQLite files are missing', async () => {
  const root = join(directory, 'json-only')
  const first = makeAnchor({ directory: root })
  await first.advance(taskId, record(0))
  first.close()
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(root, 'anchor-locks.sqlite' + suffix), { force: true })
  const cold = makeAnchor({ directory: root })
  assert.deepEqual(await cold.get(taskId), record(0))
  await cold.advance(taskId, record(1))
  assert.deepEqual(await cold.get(taskId), record(1))
})

test('file anchor retries idempotently after a post-rename SQLite commit failure', async () => {
  const root = join(directory, 'commit-failure')
  const anchor = makeAnchor({ directory: root, lockTimeoutMs: 2_000 })
  const mutable = probe(anchor) as CommitProbe
  const original = mutable.commit.bind(mutable)
  let failOnce = true
  mutable.commit = (database) => {
    if (failOnce) {
      failOnce = false
      throw new Error('injected commit failure')
    }
    original(database)
  }
  await assert.rejects(anchor.advance(taskId, record(0)), /injected commit failure/)
  assert.deepEqual(await anchor.get(taskId), record(0))
  await anchor.advance(taskId, record(0))
  assert.deepEqual(await anchor.get(taskId), record(0))
})

test('file anchor preserves the primary commit failure when rollback and temporary cleanup also fail', async () => {
  const root = join(directory, 'commit-cleanup-failure')
  mkdirSync(root, { recursive: true })
  const anchor = makeAnchor({ directory: root, lockTimeoutMs: 2_000 })
  const mutable = probe(anchor) as TransactionProbe & { prepareAtomicRecord(path: string, content: string): string; renameAtomicSync(temporary: string, path: string): void }
  const stuckTemporary = join(root, 'stuck.tmp')
  mkdirSync(stuckTemporary)
  writeFileSync(join(stuckTemporary, 'child'), 'keep temporary cleanup failing')
  const primary = new Error('injected primary commit failure')
  mutable.prepareAtomicRecord = () => stuckTemporary
  mutable.beginImmediate = (_database, onAcquired) => { onAcquired() }
  mutable.renameAtomicSync = () => { throw primary }
  await assert.rejects(anchor.advance(taskId, record(0)), (error) => {
    assert.equal(error, primary)
    const cleanup = (error as Error & { cleanupError?: unknown }).cleanupError
    assert.ok(Array.isArray(cleanup), 'rollback and temporary cleanup failures must remain as separate attached errors: ' + String(cleanup))
    assert.equal(cleanup.length, 2)
    assert.match(String(cleanup[0]), /rollback|no transaction/i)
    assert.match(String(cleanup[1]), /ENOTEMPTY|EEXIST|EPERM|EACCES|EISDIR|ERR_FS_EISDIR/i)
    return true
  })
})

test('file anchor removes its staged record when BEGIN fails before a transaction starts', async () => {
  const root = join(directory, 'begin-failure')
  const anchor = makeAnchor({ directory: root, lockTimeoutMs: 2_000 })
  const mutable = probe(anchor) as TransactionProbe
  const primary = new Error('injected BEGIN failure')
  mutable.beginImmediate = () => { throw primary }
  await assert.rejects(anchor.advance(taskId, record(0)), (error) => error === primary)
  assert.deepEqual(readdirSync(root).filter((name) => name.endsWith('.tmp')), [])
  assert.equal(existsSync(join(root, taskId + '.anchor.json')), false)
})

test('file anchor does not yield between BEGIN and COMMIT', async () => {
  const root = join(directory, 'no-await-transaction')
  const anchor = makeAnchor({ directory: root, lockTimeoutMs: 2_000 })
  const mutable = probe(anchor) as TransactionProbe
  const originalBegin = mutable.beginImmediate.bind(mutable)
  const originalCommit = mutable.commit.bind(mutable)
  let microtaskRan = false
  mutable.beginImmediate = (database, onAcquired) => {
    originalBegin(database, onAcquired)
    queueMicrotask(() => { microtaskRan = true })
  }
  mutable.commit = (database) => {
    assert.equal(microtaskRan, false)
    originalCommit(database)
    assert.equal(microtaskRan, false)
  }
  await anchor.advance(taskId, record(0))
  assert.equal(microtaskRan, true)
  assert.deepEqual(await anchor.get(taskId), record(0))
})

test('file anchor recovers when a real child dies after rename before SQLite commit', async () => {
  const root = join(directory, 'killed-before-commit')
  mkdirSync(root, { recursive: true })
  const moduleUrl = new URL('../src/agent/fileAgentTaskStateAnchor.ts', import.meta.url).href
  const script = [
    'import { FileAgentTaskStateAnchor } from ' + JSON.stringify(moduleUrl),
    'const anchor = new FileAgentTaskStateAnchor({ directory: ' + JSON.stringify(root) + ', lockStaleMs: 40, lockHeartbeatMs: 5 })',
    'anchor.commit = () => { console.log("ready"); setInterval(() => {}, 1000) }',
    'await anchor.advance(' + JSON.stringify(taskId) + ', ' + JSON.stringify(record(0)) + ')',
  ].join(';')
  await killReadyChild(script)
  const cold = makeAnchor({ directory: root, lockTimeoutMs: 2_000, lockStaleMs: 40, lockHeartbeatMs: 5, lockPollMs: 2 })
  assert.deepEqual(await cold.get(taskId), record(0))
  await cold.advance(taskId, record(0))
})

test('file anchor cold-starts one winner from four conflicting process records', async () => {
  const root = join(directory, 'process-conflicts')
  mkdirSync(root, { recursive: true })
  const moduleUrl = new URL('../src/agent/fileAgentTaskStateAnchor.ts', import.meta.url).href
  const records = Array.from({ length: 4 }, (_, index) => record(0, sha256('conflicting-record-' + index)))
  const results = await Promise.allSettled(records.map((value) => {
    const script = [
      'import { FileAgentTaskStateAnchor } from ' + JSON.stringify(moduleUrl),
      'const anchor = new FileAgentTaskStateAnchor({ directory: ' + JSON.stringify(root) + ', lockTimeoutMs: 5000 })',
      'await anchor.advance(' + JSON.stringify(taskId) + ', ' + JSON.stringify(value) + ')',
    ].join(';')
    return execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
    })
  }))
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter((result) => result.status === 'rejected').length, 3)
  const winner = results.findIndex((result) => result.status === 'fulfilled')
  const cold = makeAnchor({ directory: root })
  assert.deepEqual(await cold.get(taskId), records[winner])
})

test('file anchor heartbeat prevents a live cross-process contender from stealing a long lease', async () => {
  const root = join(directory, 'cross-process-heartbeat')
  mkdirSync(root, { recursive: true })
  const marker = join(root, 'child-attempting')
  const one = makeAnchor({ directory: root, lockStaleMs: 80, lockHeartbeatMs: 10, lockPollMs: 2, lockTimeoutMs: 3_000 })
  let entered!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  const holding = probe(one).withLock(taskId, async (assertOwnership) => {
    entered()
    await delay(260)
    await assertOwnership()
    return 'held'
  })
  await ready
  const moduleUrl = new URL('../src/agent/fileAgentTaskStateAnchor.ts', import.meta.url).href
  const script = [
    'import { FileAgentTaskStateAnchor } from ' + JSON.stringify(moduleUrl),
    'import { writeFileSync } from "node:fs"',
    'const anchor = new FileAgentTaskStateAnchor({ directory: ' + JSON.stringify(root) + ', lockStaleMs: 80, lockHeartbeatMs: 10, lockPollMs: 2, lockTimeoutMs: 3000 })',
    'writeFileSync(' + JSON.stringify(marker) + ', "ready")',
    'await anchor.advance(' + JSON.stringify(taskId) + ', ' + JSON.stringify(record(0)) + ')',
  ].join(';')
  const child = execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
  })
  void child.catch(() => undefined)
  const deadline = Date.now() + 3_000
  while (!existsSync(marker) && Date.now() < deadline) await delay(5)
  assert.equal(existsSync(marker), true, 'cross-process contender did not start')
  const [held, childResult] = await Promise.allSettled([holding, child])
  if (held.status === 'rejected') throw held.reason
  if (childResult.status === 'rejected') throw childResult.reason
  assert.equal(held.status, 'fulfilled')
  assert.equal(childResult.status, 'fulfilled')
  assert.deepEqual(await one.get(taskId), record(0))
})

test('file anchor rejects future or incompatible SQLite lock schemas', async () => {
  const futureRoot = join(directory, 'future-schema')
  mkdirSync(futureRoot, { recursive: true })
  const future = new DatabaseSync(join(futureRoot, 'anchor-locks.sqlite'))
  future.exec('PRAGMA user_version = 2')
  future.close()
  const futureAnchor = makeAnchor({ directory: futureRoot, lockTimeoutMs: 100 })
  await assert.rejects(futureAnchor.advance(taskId, record(0)), /Unsupported agent task state anchor lock schema version/)

  const incompatibleRoot = join(directory, 'incompatible-schema')
  mkdirSync(incompatibleRoot, { recursive: true })
  const incompatible = new DatabaseSync(join(incompatibleRoot, 'anchor-locks.sqlite'))
  incompatible.exec('CREATE TABLE anchor_locks (task_id TEXT PRIMARY KEY, token TEXT)')
  incompatible.exec('PRAGMA user_version = 1')
  incompatible.close()
  const incompatibleAnchor = makeAnchor({ directory: incompatibleRoot, lockTimeoutMs: 100 })
  await assert.rejects(incompatibleAnchor.advance(taskId, record(0)), /schema is incompatible/)
})
