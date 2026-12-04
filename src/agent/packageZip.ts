import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { sha256 } from '../core/hash.ts'
import { buildAgentPackageManifest, verifyAgentAssetReferences, type AgentTaskState, type VerifiedAgentPackageManifest } from './interaction.ts'
import { buildAgentPackageContents, buildStoredZip, packageAssetEntryName, packageSourceEntryName, readAgentPackageCreatedAt, type StoredZipEntry } from './packageArchive.ts'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Build a deterministic stored ZIP from verified asset bytes, then bind its real bytes to a trusted manifest. */
export async function createAgentZipPackage(
  state: AgentTaskState,
  packagePath: string,
  now = new Date().toISOString(),
  onPublished?: () => void,
  removeFile: (path: string) => Promise<void> = unlink,
): Promise<VerifiedAgentPackageManifest> {
  if (state.phase !== 'packaging') throw new Error('ZIP packages can only be created during packaging')
  if (state.review.status !== 'passed') throw new Error('ZIP packages require a passed review record')
  const assets = await verifyAgentAssetReferences(state.assets)
  const entries: StoredZipEntry[] = []
  for (const [index, asset] of assets.entries()) {
    const data = await readFile(asset.path)
    if (sha256(data) !== asset.hash) throw new Error('Asset bytes changed before ZIP packaging: ' + asset.path)
    entries.push({ name: packageAssetEntryName(index, asset), data })
  }
  if (state.delivery) {
    const sourceImages = state.sourceImages.filter((image) => state.delivery!.products.some((product) => product.imagePlan.items.some((item) => item.sourceImageId === image.id) || product.skuSourceMap.some((item) => item.sourceImageId === image.id))).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    for (const [index, source] of sourceImages.entries()) {
      const data = await readFile(source.path)
      if (sha256(data) !== source.hash) throw new Error('Source image bytes changed before ZIP packaging: ' + source.path)
      entries.push({ name: packageSourceEntryName(index, source.id, source.path), data })
    }
    entries.push({ name: 'delivery.json', data: Buffer.from(JSON.stringify(state.delivery, null, 2) + '\n', 'utf8') })
  }
  entries.push({
    name: 'package-contents.json',
    data: Buffer.from(JSON.stringify(buildAgentPackageContents(state, now), null, 2) + '\n', 'utf8'),
  })
  const bytes = buildStoredZip(entries, now)
  const destination = resolve(packagePath)
  const temporary = destination + '.' + process.pid + '.' + randomUUID() + '.tmp'
  let published = false
  let temporaryCleanupAttempted = false
  let temporaryCleanupError: unknown
  const warnings: string[] = []
  const removeTemporary = async (): Promise<void> => {
    if (temporaryCleanupAttempted) return
    temporaryCleanupAttempted = true
    try {
      await removeFile(temporary)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      temporaryCleanupError = error
    }
  }
  try {
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    let adopted = false
    try {
      await link(temporary, destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      adopted = true
    }
    if (adopted) {
      const existingBytes = await readFile(destination)
      const existingCreatedAt = readAgentPackageCreatedAt(existingBytes)
      await removeTemporary()
      if (temporaryCleanupError) warnings.push('Temporary ZIP cleanup failed for ' + temporary + ': ' + errorMessage(temporaryCleanupError))
      return await buildAgentPackageManifest(state, destination, existingCreatedAt, warnings)
    }
    published = true
    onPublished?.()
    await removeTemporary()
    if (temporaryCleanupError) warnings.push('Temporary ZIP cleanup failed for ' + temporary + ': ' + errorMessage(temporaryCleanupError))
    return await buildAgentPackageManifest(state, destination, now, warnings)
  } catch (error) {
    const errors: unknown[] = [error]
    if (published) {
      try {
        await removeFile(destination)
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(cleanupError)
      }
    }
    if (temporaryCleanupError) errors.push(temporaryCleanupError)
    else {
      await removeTemporary()
      if (temporaryCleanupError) errors.push(temporaryCleanupError)
    }
    if (errors.length === 1) throw errors[0]
    throw new AggregateError(errors, 'Agent ZIP package publication cleanup failed')
  }
}
