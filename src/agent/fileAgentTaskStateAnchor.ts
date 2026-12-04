import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { AGENT_TASK_SCHEMA_VERSION, LEGACY_AGENT_TASK_SCHEMA_VERSION, PREVIOUS_AGENT_TASK_SCHEMA_VERSION } from './interaction.ts'
import type { AgentTaskStateAnchor, AgentTaskStateAnchorRecord } from './taskStateStore.ts'

const taskIdPattern = /^agent_task_[a-f0-9]{24}$/
const anchorLockSchemaVersion = 1
const anchorRecordSchema = z.object({
  schemaVersion: z.union([z.literal(LEGACY_AGENT_TASK_SCHEMA_VERSION), z.literal(PREVIOUS_AGENT_TASK_SCHEMA_VERSION), z.literal(AGENT_TASK_SCHEMA_VERSION)]),
  taskId: z.string().regex(taskIdPattern),
  revision: z.number().int().nonnegative(),
  stateHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

interface LockLease {
  readonly token: string
  readonly fence: number
  commitInProgress: boolean
}

interface LockRow {
  token: string
  pid: number
  heartbeat_at: number
  fence: number
  active: number
}

export interface FileAgentTaskStateAnchorOptions {
  readonly directory: string
  readonly lockTimeoutMs?: number
  readonly lockStaleMs?: number
  readonly lockHeartbeatMs?: number
  readonly lockPollMs?: number
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  return String((error as { code?: unknown }).code)
}

function hasCode(error: unknown, code: string): boolean {
  return errorCode(error) === code
}

function attachCleanupError(primary: unknown, cleanup: unknown): void {
  if (primary === null || (typeof primary !== 'object' && typeof primary !== 'function')) return
  const target = primary as { cleanupError?: unknown }
  if (target.cleanupError === undefined) target.cleanupError = cleanup
  else if (Array.isArray(target.cleanupError)) target.cleanupError.push(cleanup)
  else target.cleanupError = [target.cleanupError, cleanup]
}

function sqliteErrorCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('errcode' in error)) return undefined
  const value = (error as { errcode?: unknown }).errcode
  return typeof value === 'number' ? value : undefined
}

function isSqliteBusy(error: unknown): boolean {
  const code = sqliteErrorCode(error)
  return code === 5 || code === 6
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !hasCode(error, 'ESRCH')
  }
}

function isUnsupportedDirectorySyncError(error: unknown): boolean {
  return ['EISDIR', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].some((code) => hasCode(error, code))
    || (process.platform === 'win32' && hasCode(error, 'EPERM'))
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/**
 * Durable high-water anchor for agent task states.
 *
 * The JSON anchor remains the authoritative, backwards-compatible record. A
 * built-in SQLite lease serializes writers across processes and supplies a
 * fencing token that is rechecked inside the same transaction that commits the
 * JSON record. A process-wide queue serializes all instances for the same
 * directory so synchronous SQLite calls cannot starve another instance's I/O.
 * Cross-process busy waits use a finite SQLite timeout and asynchronous retry.
 *
 * Operational prerequisite: stop every legacy filesystem-lock writer before
 * upgrading. Legacy .anchor.lock directories are rejected and rechecked before
 * commit, but old and new lock protocols are not safe to run concurrently.
 */
export class FileAgentTaskStateAnchor implements AgentTaskStateAnchor {
  private static readonly operationTails = new Map<string, Promise<void>>()
  readonly directory: string
  private readonly lockTimeoutMs: number
  private readonly lockStaleMs: number
  private readonly lockHeartbeatMs: number
  private readonly lockPollMs: number
  private databaseHandle: DatabaseSync | undefined

  constructor(options: FileAgentTaskStateAnchorOptions) {
    if (!options.directory.trim()) throw new Error('Agent task state anchor directory is required')
    this.directory = resolve(options.directory.trim())
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000
    this.lockStaleMs = options.lockStaleMs ?? 120_000
    this.lockPollMs = options.lockPollMs ?? 25
    this.lockHeartbeatMs = options.lockHeartbeatMs ?? Math.min(5_000, Math.max(1, Math.floor(this.lockStaleMs / 3)))
    if (this.lockTimeoutMs < 0 || this.lockStaleMs <= 1 || this.lockPollMs <= 0) {
      throw new Error('Agent task state anchor lock timings must be positive')
    }
    if (this.lockHeartbeatMs <= 0 || this.lockHeartbeatMs >= this.lockStaleMs) {
      throw new Error('Agent task state anchor lock heartbeat must be positive and shorter than the stale timeout')
    }
  }

  close(): void {
    this.databaseHandle?.close()
    this.databaseHandle = undefined
  }

  async get(taskId: string): Promise<AgentTaskStateAnchorRecord | undefined> {
    this.assertTaskId(taskId)
    return this.readRecordSync(taskId)
  }

  private readRecordSync(taskId: string): AgentTaskStateAnchorRecord | undefined {
    this.assertTaskId(taskId)
    let serialized: string
    const path = this.recordPath(taskId)
    let info
    try { info = lstatSync(path) }
    catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error('Agent task state anchor record must be a regular single-link file')
    let current = resolve(this.directory)
    while (true) {
      const directoryInfo = lstatSync(current)
      if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) throw new Error('Agent task state anchor root must not pass through a symbolic link or non-directory')
      if (relative(current, realpathSync(current)) !== '') throw new Error('Agent task state anchor root must not pass through a symbolic link or junction')
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    const canonicalRoot = realpathSync(this.directory)
    const canonicalPath = realpathSync(path)
    const rel = relative(canonicalRoot, canonicalPath)
    if (!rel || rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) throw new Error('Agent task state anchor record escapes its root')
    const descriptor = openSync(canonicalPath, 'r')
    let failure: unknown
    try {
      const opened = fstatSync(descriptor)
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink > 1) throw new Error('Agent task state anchor record changed while it was being opened')
      serialized = readFileSync(descriptor, 'utf8')
    } catch (error) {
      failure = error
      throw error
    } finally {
      try { closeSync(descriptor) }
      catch (error) {
        if (failure === undefined) throw error
        attachCleanupError(failure, error)
      }
    }
    let parsed: AgentTaskStateAnchorRecord
    try {
      parsed = anchorRecordSchema.parse(JSON.parse(serialized) as unknown)
    } catch (error) {
      throw new Error('Agent task state anchor record is corrupt: ' + taskId, { cause: error })
    }
    if (parsed.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    return Object.freeze({ ...parsed })
  }

  async advance(taskId: string, record: AgentTaskStateAnchorRecord): Promise<void> {
    this.assertTaskId(taskId)
    const parsed = anchorRecordSchema.parse(record)
    if (parsed.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    await mkdir(this.directory, { recursive: true })
    await this.withLock(taskId, async (_assertOwnership, lease) => {
      await this.commitAdvance(taskId, parsed, lease)
    })
  }

  private assertTaskId(taskId: string): void {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
  }

  private recordPath(taskId: string): string {
    return join(this.directory, taskId + '.anchor.json')
  }

  private databasePath(): string {
    return join(this.directory, 'anchor-locks.sqlite')
  }

  private legacyLockPath(taskId: string): string {
    return join(this.directory, taskId + '.anchor.lock')
  }

  private database(): DatabaseSync {
    if (this.databaseHandle) return this.databaseHandle
    mkdirSync(this.directory, { recursive: true })
    const startedAt = Date.now()
    while (true) {
      let database: DatabaseSync | undefined
      try {
        database = new DatabaseSync(this.databasePath(), { timeout: Math.max(1, this.lockPollMs) })
        this.initializeDatabase(database)
        this.databaseHandle = database
        return database
      } catch (error) {
        try {
          database?.close()
        } catch (cleanupError) {
          attachCleanupError(error, cleanupError)
        }
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        sleepSync(this.lockPollMs)
      }
    }
  }

  private initializeDatabase(database: DatabaseSync): void {
    const startedAt = Date.now()
    while (true) {
      let transactionStarted = false
      try {
        database.exec('PRAGMA synchronous = FULL')
        database.exec('PRAGMA journal_mode = WAL')
        database.exec('BEGIN IMMEDIATE')
        transactionStarted = true
        const version = (database.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0
        if (version > anchorLockSchemaVersion) throw new Error('Unsupported agent task state anchor lock schema version: ' + version)
        const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'anchor_locks'").get() as { name?: string } | undefined
        if (!table) {
          database.exec(`CREATE TABLE anchor_locks (
            task_id TEXT PRIMARY KEY,
            token TEXT NOT NULL,
            pid INTEGER NOT NULL,
            heartbeat_at INTEGER NOT NULL,
            fence INTEGER NOT NULL,
            active INTEGER NOT NULL DEFAULT 1
          )`)
        } else {
          const columns = database.prepare('PRAGMA table_info(anchor_locks)').all() as { name?: string }[]
          const names = columns.map((column) => column.name)
          if (!names.includes('active')) {
            const legacy = ['task_id', 'token', 'pid', 'heartbeat_at', 'fence']
            if (names.length !== legacy.length || legacy.some((name) => !names.includes(name))) {
              throw new Error('Agent task state anchor lock schema is incompatible')
            }
            database.exec('ALTER TABLE anchor_locks ADD COLUMN active INTEGER NOT NULL DEFAULT 1')
          }
          this.assertLockSchema(database)
        }
        database.exec('PRAGMA user_version = ' + anchorLockSchemaVersion)
        database.exec('COMMIT')
        transactionStarted = false
        return
      } catch (error) {
        if (transactionStarted) {
          try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(error, cleanupError) }
        }
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        sleepSync(this.lockPollMs)
      }
    }
  }

  private assertLockSchema(database: DatabaseSync): void {
    const columns = database.prepare('PRAGMA table_info(anchor_locks)').all() as { name?: string; type?: string; notnull?: number; pk?: number }[]
    const expected = [
      { name: 'task_id', type: 'TEXT', notnull: 0, pk: 1 },
      { name: 'token', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'pid', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'heartbeat_at', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'fence', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'active', type: 'INTEGER', notnull: 1, pk: 0 },
    ]
    if (columns.length !== expected.length || expected.some((column, index) => {
      const actual = columns[index]
      return !actual || actual.name !== column.name || actual.type?.toUpperCase() !== column.type || actual.notnull !== column.notnull || actual.pk !== column.pk
    })) {
      throw new Error('Agent task state anchor lock schema is incompatible')
    }
  }

  private transaction<T>(operation: () => T): T {
    const database = this.database()
    database.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      database.exec('COMMIT')
      return result
    } catch (error) {
      try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(error, cleanupError) }
      throw error
    }
  }

  private readLease(taskId: string): LockRow | undefined {
    return this.database().prepare('SELECT token, pid, heartbeat_at, fence, active FROM anchor_locks WHERE task_id = ?').get(taskId) as unknown as LockRow | undefined
  }

  private writeLease(taskId: string, lease: LockLease, pid: number, heartbeatAt: number, fence: number): void {
    this.database().prepare(`INSERT INTO anchor_locks (task_id, token, pid, heartbeat_at, fence, active)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(task_id) DO UPDATE SET
        token = excluded.token,
        pid = excluded.pid,
        heartbeat_at = excluded.heartbeat_at,
        fence = excluded.fence,
        active = 1`).run(taskId, lease.token, pid, heartbeatAt, fence)
  }

  private isStaleLease(row: LockRow, now: number): boolean {
    return !isProcessAlive(row.pid) || now - row.heartbeat_at > this.lockStaleMs
  }

  private assertNoLegacyLock(taskId: string): void {
    try {
      statSync(this.legacyLockPath(taskId))
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return
      throw error
    }
    throw new Error('Legacy filesystem agent task state anchor lock is not supported by the transactional lock backend: ' + taskId)
  }

  private async acquireLease(taskId: string): Promise<LockLease> {
    const startedAt = Date.now()
    while (true) {
      this.assertNoLegacyLock(taskId)
      try {
        const lease = this.transaction(() => {
          const current = this.readLease(taskId)
          const now = Date.now()
          if (current?.active && !this.isStaleLease(current, now)) return undefined
          const token = randomUUID()
          const fence = (current?.fence ?? 0) + 1
          this.writeLease(taskId, { token, fence, commitInProgress: false }, process.pid, now, fence)
          return { token, fence, commitInProgress: false } satisfies LockLease
        })
        if (lease) return lease
      } catch (error) {
        if (!isSqliteBusy(error)) throw error
      }
      if (Date.now() - startedAt >= this.lockTimeoutMs) {
        throw new Error('Timed out waiting for agent task state anchor lock: ' + taskId)
      }
      await delay(this.lockPollMs)
    }
  }

  private assertLease(taskId: string, lease: LockLease): void {
    this.transaction(() => {
      const current = this.readLease(taskId)
      if (!current || current.active !== 1 || current.token !== lease.token || current.fence !== lease.fence) {
        throw new Error('Agent task state anchor lock ownership was lost')
      }
      this.database().prepare('UPDATE anchor_locks SET heartbeat_at = ? WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
        .run(Date.now(), taskId, lease.token, lease.fence)
    })
  }

  private releaseLease(taskId: string, lease: LockLease): void {
    this.database().prepare('UPDATE anchor_locks SET active = 0 WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
      .run(taskId, lease.token, lease.fence)
  }

  private withLock<T>(taskId: string, operation: (assertOwnership: () => Promise<void>, lease: LockLease) => Promise<T>): Promise<T> {
    const key = resolve(this.directory)
    const previous = FileAgentTaskStateAnchor.operationTails.get(key) ?? Promise.resolve()
    const run = previous.then(() => this.withLockSerialized(taskId, operation))
    const tail = run.then(() => undefined, () => undefined)
    FileAgentTaskStateAnchor.operationTails.set(key, tail)
    void tail.then(() => {
      if (FileAgentTaskStateAnchor.operationTails.get(key) === tail) FileAgentTaskStateAnchor.operationTails.delete(key)
    })
    return run
  }

  private async withLockSerialized<T>(taskId: string, operation: (assertOwnership: () => Promise<void>, lease: LockLease) => Promise<T>): Promise<T> {
    const lease = await this.acquireLease(taskId)
    let heartbeatStopped = false
    let heartbeatInFlight = Promise.resolve()
    let heartbeatFailure: unknown
    const heartbeat = setInterval(() => {
      if (heartbeatStopped || lease.commitInProgress) return
      heartbeatInFlight = heartbeatInFlight.then(async () => {
        if (heartbeatStopped || lease.commitInProgress) return
        try {
          this.assertLease(taskId, lease)
        } catch (error) {
          if (!isSqliteBusy(error)) heartbeatFailure = error
        }
      })
    }, this.lockHeartbeatMs)
    heartbeat.unref?.()
    try {
      const result = await operation(async () => {
        if (heartbeatFailure) throw heartbeatFailure
        await this.assertLeaseWithRetry(taskId, lease)
      }, lease)
      if (heartbeatFailure) throw heartbeatFailure
      return result
    } finally {
      heartbeatStopped = true
      clearInterval(heartbeat)
      await heartbeatInFlight
      await this.releaseLeaseWithRetry(taskId, lease)
    }
  }

  private async assertLeaseWithRetry(taskId: string, lease: LockLease): Promise<void> {
    const startedAt = Date.now()
    while (true) {
      try {
        this.assertLease(taskId, lease)
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        await delay(this.lockPollMs)
      }
    }
  }

  private async releaseLeaseWithRetry(taskId: string, lease: LockLease): Promise<void> {
    const startedAt = Date.now()
    while (true) {
      try {
        this.releaseLease(taskId, lease)
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        await delay(this.lockPollMs)
      }
    }
  }

  private beginImmediate(database: DatabaseSync, onAcquired: () => void): void {
    const startedAt = Date.now()
    while (true) {
      try {
        database.exec('BEGIN IMMEDIATE')
        onAcquired()
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        sleepSync(this.lockPollMs)
      }
    }
  }

  private commit(database: DatabaseSync): void {
    const startedAt = Date.now()
    while (true) {
      try {
        database.exec('COMMIT')
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        sleepSync(this.lockPollMs)
      }
    }
  }

  private async commitAdvance(taskId: string, parsed: AgentTaskStateAnchorRecord, lease: LockLease): Promise<void> {
    const database = this.database()
    const recordPath = this.recordPath(taskId)
    const temporary = this.prepareAtomicRecord(recordPath, JSON.stringify(parsed, null, 2) + '\n')
    let transactionStarted = false
    let failure: unknown
    try {
      this.beginImmediate(database, () => { lease.commitInProgress = true })
      transactionStarted = true
      const currentLease = this.readLease(taskId)
      if (!currentLease || currentLease.active !== 1 || currentLease.token !== lease.token || currentLease.fence !== lease.fence) {
        throw new Error('Agent task state anchor lock ownership was lost')
      }
      this.assertNoLegacyLock(taskId)
      database.prepare('UPDATE anchor_locks SET heartbeat_at = ? WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
        .run(Date.now(), taskId, lease.token, lease.fence)
      const current = this.readRecordSync(taskId)
      if (!current) {
        if (parsed.revision !== 0) throw new Error('Agent task state anchor cannot bootstrap a non-initial revision')
      } else if (parsed.revision < current.revision) {
        throw new Error('Agent task state anchor must advance monotonically')
      } else if (parsed.revision > current.revision + 1) {
        throw new Error('Agent task state anchor revision must advance by exactly one')
      } else if (parsed.revision === current.revision) {
        if (parsed.stateHash !== current.stateHash || parsed.schemaVersion !== current.schemaVersion) {
          throw new Error('Agent task state anchor cannot replace a revision with different content')
        }
        rmSync(temporary, { force: true })
        this.commit(database)
        return
      }
      this.renameAtomicSync(temporary, recordPath)
      this.syncDirectorySync(recordPath)
      this.commit(database)
    } catch (error) {
      failure = error
      if (transactionStarted) {
        try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(failure, cleanupError) }
      }
      throw error
    } finally {
      try { rmSync(temporary, { force: true }) }
      catch (cleanupError) {
        if (failure === undefined) throw cleanupError
        attachCleanupError(failure, cleanupError)
      } finally {
        lease.commitInProgress = false
      }
    }
  }

  private prepareAtomicRecord(path: string, content: string): string {
    const temporary = path + '.' + randomUUID() + '.tmp'
    let handle: number | undefined
    try {
      handle = openSync(temporary, 'wx', 0o600)
      writeFileSync(handle, content, 'utf8')
      fsyncSync(handle)
      closeSync(handle)
      handle = undefined
      return temporary
    } catch (error) {
      if (handle !== undefined) {
        try { closeSync(handle) } catch (cleanupError) { attachCleanupError(error, cleanupError) }
      }
      try { rmSync(temporary, { force: true }) } catch (cleanupError) { attachCleanupError(error, cleanupError) }
      throw error
    }
  }

  private renameAtomicSync(temporary: string, path: string): void {
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temporary, path)
        return
      } catch (error) {
        const code = errorCode(error)
        if (attempt >= 4 || !code || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error
        sleepSync(10 * 2 ** attempt)
      }
    }
  }

  private syncDirectorySync(path: string): void {
    let handle: number | undefined
    try {
      handle = openSync(dirname(path), 'r')
    } catch (error) {
      if (isUnsupportedDirectorySyncError(error)) return
      throw error
    }
    let failure: unknown
    try {
      fsyncSync(handle)
    } catch (error) {
      if (isUnsupportedDirectorySyncError(error)) return
      failure = error
      throw error
    } finally {
      try { closeSync(handle) }
      catch (cleanupError) {
        if (failure === undefined) throw cleanupError
        attachCleanupError(failure, cleanupError)
      }
    }
  }
}
