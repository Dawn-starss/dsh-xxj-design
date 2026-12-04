import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { sha256 } from '../core/hash.ts'
import type { AgentAssetReference, AgentTaskState } from './interaction.ts'
import { agentDeliveryContractSchema, agentDeliveryHash } from './delivery.ts'

export interface StoredZipEntry {
  readonly name: string
  readonly data: Buffer
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(iso: string): { time: number; date: number } {
  const value = new Date(iso)
  if (!Number.isFinite(value.getTime())) throw new Error('Package timestamp is invalid')
  const year = Math.min(2107, Math.max(1980, value.getUTCFullYear()))
  return {
    time: (value.getUTCHours() << 11) | (value.getUTCMinutes() << 5) | Math.floor(value.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((value.getUTCMonth() + 1) << 5) | value.getUTCDate(),
  }
}

function safeComponent(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '')
  return safe || 'item'
}

export function assertSafeEntryName(name: string): void {
  if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error('ZIP package contains an unsafe entry name')
  }
  if (name.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('ZIP package contains an unsafe entry name')
  }
}

export function packageAssetEntryName(index: number, asset: AgentAssetReference): string {
  const extension = extname(asset.path).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.bin'
  return 'assets/' + String(index + 1).padStart(3, '0') + '-' + safeComponent(asset.assetId) + extension
}

export function packageSourceEntryName(index: number, sourceImageId: string, path: string): string {
  return 'sources/' + String(index + 1).padStart(3, '0') + '-' + safeComponent(sourceImageId) + (extname(path).toLowerCase() || '.bin')
}

function extname(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot) : ''
}

export function buildAgentPackageContents(
  state: AgentTaskState,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
) {
  return {
    schemaVersion: state.schemaVersion,
    taskId: state.taskId,
    revision: binding?.revision ?? state.revision,
    stateHash: binding?.stateHash ?? sha256(JSON.stringify(state, null, 2) + '\n'),
    createdAt,
    reviewStatus: state.review.status,
    productIds: state.groups.map((group) => group.productId),
    assets: state.assets,
    ...(state.delivery ? { deliveryHash: agentDeliveryHash(state.delivery) } : {}),
  }
}

export function buildStoredZip(entries: readonly StoredZipEntry[], iso: string): Buffer {
  if (entries.length > 0xffff) throw new Error('ZIP package has too many entries')
  const names = new Set<string>()
  for (const entry of entries) {
    assertSafeEntryName(entry.name)
    if (names.has(entry.name)) throw new Error('ZIP package entry names must be unique')
    names.add(entry.name)
  }
  const { time, date } = dosDateTime(iso)
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    if (entry.data.length > 0xffffffff) throw new Error('ZIP entry exceeds the non-ZIP64 size limit')
    const name = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(entry.data.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, entry.data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(entry.data.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + entry.data.length
  }
  const centralDirectory = Buffer.concat(centrals)
  if (offset > 0xffffffff || centralDirectory.length > 0xffffffff) throw new Error('ZIP package exceeds the non-ZIP64 size limit')
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, end])
}

function requireRange(bytes: Buffer, offset: number, length: number, label: string): void {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new Error('ZIP package is truncated or malformed: ' + label)
  }
}

export function parseStoredZip(bytes: Buffer): StoredZipEntry[] {
  if (bytes.length < 22) throw new Error('ZIP package is too short')
  const eocd = bytes.length - 22
  if (bytes.readUInt32LE(eocd) !== 0x06054b50 || bytes.readUInt16LE(eocd + 20) !== 0) {
    throw new Error('ZIP package end record is invalid')
  }
  const disk = bytes.readUInt16LE(eocd + 4)
  const centralDisk = bytes.readUInt16LE(eocd + 6)
  const diskEntries = bytes.readUInt16LE(eocd + 8)
  const totalEntries = bytes.readUInt16LE(eocd + 10)
  const centralSize = bytes.readUInt32LE(eocd + 12)
  const centralOffset = bytes.readUInt32LE(eocd + 16)
  if (disk !== 0 || centralDisk !== 0 || diskEntries !== totalEntries || totalEntries === 0xffff) {
    throw new Error('ZIP package multi-disk or ZIP64 records are not supported')
  }
  if (centralOffset + centralSize !== eocd) throw new Error('ZIP package central directory bounds are invalid')
  const entries: StoredZipEntry[] = []
  const names = new Set<string>()
  const localRanges: Array<{ start: number; end: number }> = []
  let cursor = centralOffset
  for (let index = 0; index < totalEntries; index += 1) {
    requireRange(bytes, cursor, 46, 'central header')
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP package central header is invalid')
    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const crc = bytes.readUInt32LE(cursor + 16)
    const compressedSize = bytes.readUInt32LE(cursor + 20)
    const uncompressedSize = bytes.readUInt32LE(cursor + 24)
    const nameLength = bytes.readUInt16LE(cursor + 28)
    const extraLength = bytes.readUInt16LE(cursor + 30)
    const commentLength = bytes.readUInt16LE(cursor + 32)
    const localOffset = bytes.readUInt32LE(cursor + 42)
    if ((flags & ~0x0800) !== 0 || method !== 0 || compressedSize !== uncompressedSize || compressedSize === 0xffffffff) {
      throw new Error('ZIP package entries must be unencrypted stored non-ZIP64 files')
    }
    requireRange(bytes, cursor + 46, nameLength + extraLength + commentLength, 'central variable fields')
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength)
    const name = nameBytes.toString('utf8')
    if (!Buffer.from(name, 'utf8').equals(nameBytes)) throw new Error('ZIP package entry name is not valid UTF-8')
    assertSafeEntryName(name)
    if (names.has(name)) throw new Error('ZIP package entry names must be unique')
    names.add(name)
    requireRange(bytes, localOffset, 30, 'local header')
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP package local header is invalid')
    const localFlags = bytes.readUInt16LE(localOffset + 6)
    const localMethod = bytes.readUInt16LE(localOffset + 8)
    const localCrc = bytes.readUInt32LE(localOffset + 14)
    const localCompressedSize = bytes.readUInt32LE(localOffset + 18)
    const localUncompressedSize = bytes.readUInt32LE(localOffset + 22)
    const localNameLength = bytes.readUInt16LE(localOffset + 26)
    const localExtraLength = bytes.readUInt16LE(localOffset + 28)
    if (localFlags !== flags || localMethod !== method || localCrc !== crc
      || localCompressedSize !== compressedSize || localUncompressedSize !== uncompressedSize || localNameLength !== nameLength) {
      throw new Error('ZIP package local and central headers do not match')
    }
    requireRange(bytes, localOffset + 30, localNameLength + localExtraLength, 'local variable fields')
    if (!bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes)) {
      throw new Error('ZIP package local and central entry names do not match')
    }
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    requireRange(bytes, dataStart, compressedSize, 'entry data')
    if (dataStart + compressedSize > centralOffset) throw new Error('ZIP package entry data overlaps the central directory')
    const data = bytes.subarray(dataStart, dataStart + compressedSize)
    if (crc32(data) !== crc) throw new Error('ZIP package entry CRC does not match: ' + name)
    localRanges.push({ start: localOffset, end: dataStart + compressedSize })
    entries.push({ name, data })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  if (cursor !== centralOffset + centralSize) throw new Error('ZIP package central directory size is invalid')
  localRanges.sort((left, right) => left.start - right.start)
  let nextLocalOffset = 0
  for (const range of localRanges) {
    if (range.start !== nextLocalOffset) throw new Error('ZIP package local entries overlap or leave gaps')
    nextLocalOffset = range.end
  }
  if (nextLocalOffset !== centralOffset) throw new Error('ZIP package local entries do not match the central directory offset')
  return entries
}

export function readAgentPackageCreatedAt(bytes: Buffer): string {
  const entries = parseStoredZip(bytes)
  const contents = entries.find((entry) => entry.name === 'package-contents.json')
  if (!contents) throw new Error('ZIP package is missing package-contents.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(contents.data.toString('utf8'))
  } catch {
    throw new Error('ZIP package contents are not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || !('createdAt' in parsed)
    || typeof parsed.createdAt !== 'string' || !Number.isFinite(new Date(parsed.createdAt).getTime())) {
    throw new Error('ZIP package contents contain an invalid createdAt')
  }
  return parsed.createdAt
}

export async function buildAgentPackageEntries(
  state: AgentTaskState,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
): Promise<StoredZipEntry[]> {
  const entries: StoredZipEntry[] = []
  for (const [index, asset] of state.assets.entries()) {
    const data = await readFile(asset.path)
    if (sha256(data) !== asset.hash) throw new Error('Agent asset bytes do not match the verified asset: ' + asset.assetId)
    entries.push({ name: packageAssetEntryName(index, asset), data })
  }
  const sourceImages = state.delivery
    ? state.sourceImages.filter((image) => state.delivery!.products.some((product) => product.imagePlan.items.some((item) => item.sourceImageId === image.id) || product.skuSourceMap.some((item) => item.sourceImageId === image.id))).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    : []
  for (const [index, source] of sourceImages.entries()) {
    const data = await readFile(source.path)
    if (sha256(data) !== source.hash) throw new Error('Agent source image bytes do not match the uploaded source: ' + source.id)
    entries.push({ name: packageSourceEntryName(index, source.id, source.path), data })
  }
  if (state.delivery) entries.push({ name: 'delivery.json', data: Buffer.from(JSON.stringify(state.delivery, null, 2) + '\n', 'utf8') })
  entries.push({ name: 'package-contents.json', data: Buffer.from(JSON.stringify(buildAgentPackageContents(state, createdAt, binding), null, 2) + '\n', 'utf8') })
  return entries
}

export function verifyAgentPackageEntries(
  state: AgentTaskState,
  entries: readonly StoredZipEntry[],
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  label = 'Package',
): void {
  const expectedContents = buildAgentPackageContents(state, createdAt, binding)
  if (state.delivery) agentDeliveryContractSchema.parse(state.delivery)
  const sourceImages = state.delivery
    ? state.sourceImages.filter((image) => state.delivery!.products.some((product) => product.imagePlan.items.some((item) => item.sourceImageId === image.id) || product.skuSourceMap.some((item) => item.sourceImageId === image.id))).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    : []
  const expectedNames = [
    ...state.assets.map((asset, index) => packageAssetEntryName(index, asset)),
    ...sourceImages.map((image, index) => packageSourceEntryName(index, image.id, image.path)),
    ...(state.delivery ? ['delivery.json'] : []),
    'package-contents.json',
  ]
  const actualNames = entries.map((entry) => entry.name)
  if (actualNames.length !== expectedNames.length || expectedNames.some((name) => !actualNames.includes(name))) {
    throw new Error(label + ' entries do not match the agent task assets')
  }
  const contents = entries.find((entry) => entry.name === 'package-contents.json')
  const expectedContentsBytes = Buffer.from(JSON.stringify(expectedContents, null, 2) + '\n', 'utf8')
  if (!contents || !contents.data.equals(expectedContentsBytes)) throw new Error(label + ' contents do not match the agent task')
  if (state.delivery) {
    const deliveryEntry = entries.find((entry) => entry.name === 'delivery.json')
    let packagedDelivery: unknown
    try { packagedDelivery = JSON.parse(deliveryEntry?.data.toString('utf8') ?? '') } catch { throw new Error(label + ' delivery.json is not valid JSON') }
    const parsed = agentDeliveryContractSchema.parse(packagedDelivery)
    if (agentDeliveryHash(parsed) !== agentDeliveryHash(state.delivery)) throw new Error(label + ' delivery contract does not match the agent task')
    const expectedDeliveryBytes = Buffer.from(JSON.stringify(state.delivery, null, 2) + '\n', 'utf8')
    if (!deliveryEntry?.data.equals(expectedDeliveryBytes)) throw new Error(label + ' delivery bytes are not deterministic')
  }
  for (const [index, source] of sourceImages.entries()) {
    const entry = entries.find((item) => item.name === packageSourceEntryName(index, source.id, source.path))
    if (!entry || sha256(entry.data) !== source.hash) throw new Error(label + ' source image bytes do not match the uploaded source: ' + source.id)
  }
  for (const [index, asset] of state.assets.entries()) {
    const entry = entries.find((item) => item.name === packageAssetEntryName(index, asset))
    if (!entry || sha256(entry.data) !== asset.hash) throw new Error(label + ' asset bytes do not match the verified asset: ' + asset.assetId)
  }
}

export function verifyAgentPackageBytes(
  state: AgentTaskState,
  bytes: Buffer,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
): void {
  verifyAgentPackageEntries(state, parseStoredZip(bytes), createdAt, binding, 'ZIP package')
}

export interface VerifiedAgentPackagePath {
  readonly kind: 'directory' | 'zip'
  readonly hash: string
  readonly memberNames: readonly string[]
}

export async function verifyAgentPackagePath(
  state: AgentTaskState,
  packagePath: string,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
): Promise<VerifiedAgentPackagePath> {
  const requestedPath = resolve(packagePath.trim())
  const requestedRoot = await lstat(requestedPath)
  if (requestedRoot.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  const normalizedPath = await realpath(requestedPath)
  const root = await lstat(normalizedPath)
  if (root.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  if (root.isFile()) {
    const bytes = await readFile(normalizedPath)
    verifyAgentPackageBytes(state, bytes, createdAt, binding)
    return { kind: 'zip', hash: sha256(bytes), memberNames: parseStoredZip(bytes).map((entry) => entry.name) }
  }
  if (!root.isDirectory()) throw new Error('Agent package path must be a regular file or directory')
  const files: { name: string; data: Buffer }[] = []
  const directories = new Set<string>()
  const walk = async (directory: string): Promise<void> => {
    const children = await readdir(directory, { withFileTypes: true })
    children.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    for (const child of children) {
      const absolute = join(directory, child.name)
      const name = relative(normalizedPath, absolute).split(sep).join('/')
      assertSafeEntryName(name)
      const stat = await lstat(absolute)
      if (stat.isSymbolicLink()) throw new Error('Agent package directory must not contain symbolic links')
      if (stat.isDirectory()) {
        directories.add(name)
        await walk(absolute)
      } else if (stat.isFile()) {
        files.push({ name, data: await readFile(absolute) })
      } else {
        throw new Error('Agent package directory contains a non-regular entry: ' + name)
      }
    }
  }
  await walk(normalizedPath)
  verifyAgentPackageEntries(state, files, createdAt, binding, 'Package directory')
  const expectedDirectories = new Set<string>()
  for (const file of files) {
    const parts = file.name.split('/')
    for (let index = 1; index < parts.length; index += 1) expectedDirectories.add(parts.slice(0, index).join('/'))
  }
  if (directories.size !== expectedDirectories.size || [...directories].some((name) => !expectedDirectories.has(name))) {
    throw new Error('Package directory entries do not match the agent task assets')
  }
  files.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  return verifyAgentPackageDirectoryFiles(files, directories)
}

function verifyAgentPackageDirectoryFiles(files: { name: string; data: Buffer }[], directories: Set<string>): VerifiedAgentPackagePath {
  const tree = files.map((file) => ({ name: file.name, size: file.data.length, sha256: sha256(file.data) }))
  const hash = sha256('dsh-xxj-design-agent-package-directory-v1\n' + JSON.stringify(tree) + '\n')
  return { kind: 'directory', hash, memberNames: tree.map((file) => file.name) }
}

export function verifyAgentPackagePathSync(
  state: AgentTaskState,
  packagePath: string,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
): VerifiedAgentPackagePath {
  const requestedPath = resolve(packagePath.trim())
  const requestedRoot = lstatSync(requestedPath)
  if (requestedRoot.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  const normalizedPath = realpathSync(requestedPath)
  const root = lstatSync(normalizedPath)
  if (root.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  if (root.isFile()) {
    const bytes = readFileSync(normalizedPath)
    verifyAgentPackageBytes(state, bytes, createdAt, binding)
    return { kind: 'zip', hash: sha256(bytes), memberNames: parseStoredZip(bytes).map((entry) => entry.name) }
  }
  if (!root.isDirectory()) throw new Error('Agent package path must be a regular file or directory')
  const files: { name: string; data: Buffer }[] = []
  const directories = new Set<string>()
  const walk = (directory: string): void => {
    const children = readdirSync(directory, { withFileTypes: true })
    children.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    for (const child of children) {
      const absolute = join(directory, child.name)
      const name = relative(normalizedPath, absolute).split(sep).join('/')
      assertSafeEntryName(name)
      const stat = lstatSync(absolute)
      if (stat.isSymbolicLink()) throw new Error('Agent package directory must not contain symbolic links')
      if (stat.isDirectory()) {
        directories.add(name)
        walk(absolute)
      } else if (stat.isFile()) {
        files.push({ name, data: readFileSync(absolute) })
      } else {
        throw new Error('Agent package directory contains a non-regular entry: ' + name)
      }
    }
  }
  walk(normalizedPath)
  verifyAgentPackageEntries(state, files, createdAt, binding, 'Package directory')
  const expectedDirectories = new Set<string>()
  for (const file of files) {
    const parts = file.name.split('/')
    for (let index = 1; index < parts.length; index += 1) expectedDirectories.add(parts.slice(0, index).join('/'))
  }
  if (directories.size !== expectedDirectories.size || [...directories].some((name) => !expectedDirectories.has(name))) {
    throw new Error('Package directory entries do not match the agent task assets')
  }
  files.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  return verifyAgentPackageDirectoryFiles(files, directories)
}
