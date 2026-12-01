import { randomUUID } from 'node:crypto'

export function createId(prefix: string): string {
  const normalized = prefix
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!normalized) throw new Error('ID prefix must contain letters or numbers')
  return normalized + '_' + randomUUID()
}
