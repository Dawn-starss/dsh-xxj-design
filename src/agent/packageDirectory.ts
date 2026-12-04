import { lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { AgentTaskState, VerifiedAgentPackageManifest } from './interaction.ts'
import { buildAgentPackageManifest, verifyAgentAssetReferences } from './interaction.ts'
import { assertSafeEntryName, buildAgentPackageEntries, type StoredZipEntry } from './packageArchive.ts'

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAdoptableDestinationConflict(error: unknown): boolean {
  return error instanceof Error && 'code' in error && ['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(String(error.code))
}

async function writeEntry(root: string, entry: StoredZipEntry): Promise<void> {
  assertSafeEntryName(entry.name)
  const target = join(root, ...entry.name.split('/'))
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, entry.data, { flag: 'wx' })
}

export interface AgentPackageDirectoryOptions {
  readonly onPublished?: () => void
  readonly removeDirectory?: ((path: string) => Promise<void>) | undefined
}

const directoryQueues = new Map<string, Promise<void>>()

async function withDirectoryQueue<T>(destination: string, operation: () => Promise<T>): Promise<T> {
  const previous = directoryQueues.get(destination) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  const tail = previous.then(() => current)
  directoryQueues.set(destination, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (directoryQueues.get(destination) === tail) directoryQueues.delete(destination)
  }
}

/** Publish a directly openable delivery folder without replacing existing destinations; valid folders are adopted. */
export async function createAgentPackageDirectory(
  state: AgentTaskState,
  packagePath: string,
  now = new Date().toISOString(),
  options: AgentPackageDirectoryOptions = {},
): Promise<VerifiedAgentPackageManifest> {
  const destination = resolve(packagePath.trim())
  return withDirectoryQueue(destination, async () => {
    await mkdir(dirname(destination), { recursive: true })
    await verifyAgentAssetReferences(state.assets)
    const entries = await buildAgentPackageEntries(state, now)
    const temporary = await mkdtemp(join(dirname(destination), '.' + basename(destination) + '.tmp-'))
    let reservedByThisCall = false
    let publishedByThisCall = false
    const warnings: string[] = []
    const removeDirectory = options.removeDirectory ?? ((path: string) => rm(path, { recursive: true, force: true }))
    const removeTemporary = async (): Promise<void> => {
      try { await removeDirectory(temporary) } catch (error) {
        if (!isMissing(error)) warnings.push('Package staging directory cleanup failed; staging was preserved at ' + temporary + ': ' + errorMessage(error))
      }
    }
    try {
      for (const entry of entries) await writeEntry(temporary, entry)
      try {
        // mkdir is the no-replace reservation on every platform. POSIX rename may
        // replace an empty directory, so it is only ever used on our own empty reservation.
        await mkdir(destination)
        reservedByThisCall = true
      } catch (reservationError) {
        if (!(reservationError instanceof Error && 'code' in reservationError && reservationError.code === 'EEXIST')) throw reservationError
        const existingRoot = await lstat(destination)
        if (existingRoot.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
        const existingContents = JSON.parse(await readFile(join(destination, 'package-contents.json'), 'utf8')) as { createdAt?: unknown }
        if (typeof existingContents.createdAt !== 'string' || !Number.isFinite(new Date(existingContents.createdAt).getTime())) throw new Error('Agent package directory contents contain an invalid createdAt')
        await removeTemporary()
        return await buildAgentPackageManifest(state, destination, existingContents.createdAt, warnings)
      }
      if (process.platform === 'win32') {
        try {
          await rename(temporary, destination)
        } catch (renameError) {
          if (!isAdoptableDestinationConflict(renameError)) throw renameError
          // Windows cannot replace the reserved empty directory. Remove only
          // our empty reservation; rmdir fails closed if it is no longer empty.
          await rmdir(destination)
          reservedByThisCall = false
          await rename(temporary, destination)
        }
      } else {
        await rename(temporary, destination)
      }
      publishedByThisCall = true
      options.onPublished?.()
      return await buildAgentPackageManifest(state, destination, now, warnings)
    } catch (error) {
      const errors: unknown[] = error instanceof AggregateError ? [...error.errors] : [error]
      if (publishedByThisCall) {
        try { await removeDirectory(destination) } catch (rollbackError) { if (!isMissing(rollbackError)) errors.push(rollbackError) }
      } else if (reservedByThisCall) {
        try { await rmdir(destination) } catch (rollbackError) { if (!isMissing(rollbackError)) errors.push(rollbackError) }
      }
      await removeTemporary()
      for (const warning of warnings) errors.push(new Error(warning))
      if (errors.length === 1) throw errors[0]
      throw new AggregateError(errors, 'Agent package directory publication or verification failed')
    }
  })
}
