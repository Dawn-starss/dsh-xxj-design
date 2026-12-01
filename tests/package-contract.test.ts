import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as api from '../src/index.ts'
import * as collectionApi from '../src/collection/index.ts'

const packageJson = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as Record<string, unknown>
const skill = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8')

test('package entry points and scene APIs are publicly exported', () => {
  assert.equal(packageJson.main, './dist/index.js')
  assert.equal(packageJson.types, './dist/index.d.ts')
  const exportsMap = packageJson.exports as Record<string, { types?: string; import?: string }>
  assert.equal(exportsMap['.']?.import, './dist/index.js')
  assert.equal(exportsMap['./tools']?.import, './dist/tools/index.js')
  assert.equal(exportsMap['./collection']?.import, './dist/collection/index.js')
  assert.equal(typeof api.createSceneCanvas, 'function')
  assert.equal(typeof api.getSceneVariantForRole, 'function')
  assert.equal(typeof api.buildPrompt, 'function')
  assert.equal(typeof api.generateBatch, 'function')
  assert.equal(typeof collectionApi.runOfflineCollectionPipeline, 'function')
  assert.equal(typeof api.runOfflineCollectionPipeline, 'function')
})

test('package distribution includes built entry points and builds before packing', () => {
  const files = packageJson.files as string[]
  const scripts = packageJson.scripts as Record<string, string>
  assert.ok(files.includes('dist/'))
  assert.ok(files.includes('README.md'))
  assert.ok(files.includes('SKILL.md'))
  assert.equal(scripts.prepack, 'npm run build')
})

test('skill metadata is machine-readable and keeps the offline boundary explicit', () => {
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/)
  assert.ok(frontmatter)
  assert.match(frontmatter[1]!, /^name: dsh-xxj-design$/m)
  assert.match(frontmatter[1]!, /^version: \d+\.\d+\.\d+$/m)
  assert.match(frontmatter[1]!, /^description: .+/m)
  assert.match(frontmatter[1]!, /^allowed-tools: .+/m)
  assert.match(skill, /不访问真实淘宝/)
  assert.match(skill, /run_generation 必须显式注入 runner/)
})
