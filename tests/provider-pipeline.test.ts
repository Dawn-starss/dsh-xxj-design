import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { runSharpPipeline } from '../src/agent/orchestrator.ts'

async function createFixture(path: string): Promise<void> {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#e8ddcf"/><path d="M250 470 L650 470 L700 980 L200 980 Z" fill="#8b5e3c"/><path d="M330 470 C330 220 570 220 570 470" fill="none" stroke="#5d4037" stroke-width="28"/></svg>'
  await sharp(Buffer.from(svg)).png().toFile(path)
}

async function withFixture(run: (directory: string, imagePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-provider-pipeline-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    await run(directory, imagePath)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('default pipeline stays on Sharp and writes manifest v4', async () => {
  await withFixture(async (directory, imagePath) => {
    const outputDir = join(directory, 'sharp-out')
    const result = await runSharpPipeline({
      imagePath,
      outputDir,
      categoryId: 'bag',
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
    })
    assert.equal(result.providerMode, 'sharp')
    assert.ok(result.generations.length > 0)
    assert.ok(result.generations.every((generation) => generation.providerId === 'sharp'))
    assert.equal(result.usage.cloudCalls, 0)
    assert.equal(result.usage.providerCalls, result.generations.length)
    const manifest = JSON.parse(await readFile(join(outputDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, 4)
    assert.equal(manifest.providerMode, 'sharp')
  })
})

test('ComfyUI health failure falls back to Sharp with zero cloud calls', async () => {
  await withFixture(async (directory, imagePath) => {
    const result = await runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'fallback-out'),
      categoryId: 'bag',
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
      providerMode: 'comfyui',
      comfyuiUrl: 'http://127.0.0.1:1',
      providerRequestTimeoutMs: 500,
      fallbackToSharp: true,
    })
    assert.equal(result.providerMode, 'comfyui')
    assert.ok(result.generations.length > 0)
    assert.ok(result.generations.every((generation) => generation.providerId === 'sharp'))
    assert.ok(result.generations.every((generation) => generation.warnings.some((warning) => warning.includes('healthcheck failed'))))
    assert.equal(result.usage.cloudCalls, 0)
    assert.equal(result.usage.attempts, result.generations.length)
    assert.equal(result.usage.providerCalls, result.generations.length)
  })
})

test('ComfyUI no-fallback mode rejects an unavailable service', async () => {
  await withFixture(async (directory, imagePath) => {
    await assert.rejects(runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'no-fallback-out'),
      categoryId: 'bag',
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
      providerMode: 'auto',
      comfyuiUrl: 'http://127.0.0.1:1',
      providerRequestTimeoutMs: 500,
      fallbackToSharp: false,
    }), /healthcheck failed/)
  })
})
