import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { runSharpPipeline } from '../src/agent/orchestrator.ts'

async function createFixture(path: string): Promise<void> {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#f5f2ec"/><ellipse cx="400" cy="430" rx="190" ry="250" fill="none" stroke="#b08d57" stroke-width="18"/><circle cx="400" cy="680" r="70" fill="#d4af37"/></svg>'
  await sharp(Buffer.from(svg)).png().toFile(path)
}

test('pipeline learning is idempotent and changes the next product plan', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-learning-pipeline-'))
  try {
    const imagePath = join(directory, 'necklace.png')
    const dataDir = join(directory, 'data')
    await createFixture(imagePath)
    const baseInput = {
      imagePath,
      categoryId: 'necklace',
      dataDir,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      directionChoice: { candidateId: 'warm-editorial', selected: true, feedback: '下一次沿用' },
    }
    const first = await runSharpPipeline({ ...baseInput, outputDir: join(directory, 'first-out'), productId: 'product-a' })
    assert.equal(first.assets.length, 1)
    assert.equal(first.assets[0]?.styleDirectionId, 'sharp-clean-editorial')
    assert.equal(first.learning.promptRuns, 1)
    assert.equal(first.learning.generationRuns, 1)
    assert.equal(first.learning.directionChoices, 1)
    assert.equal(first.learning.preferences, 1)
    assert.equal(first.usage.cloudCalls, 0)

    const repeated = await runSharpPipeline({ ...baseInput, outputDir: join(directory, 'repeat-out'), productId: 'product-a' })
    assert.equal(repeated.learning.promptRuns, first.learning.promptRuns)
    assert.equal(repeated.learning.generationRuns, first.learning.generationRuns)
    assert.equal(repeated.learning.directionChoices, first.learning.directionChoices)
    assert.equal(repeated.learning.preferences, first.learning.preferences)
    assert.equal(repeated.learning.events, first.learning.events)
    assert.equal(repeated.stylePlanningContext.preferredStyleDirectionId, 'warm-editorial')
    assert.match(repeated.stylePlanningContext.reasons[0] ?? '', /净权重为 1/)

    const second = await runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'second-out'),
      productId: 'product-b',
      categoryId: 'necklace',
      dataDir,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
    })
    assert.equal(second.stylePlanningContext.preferredStyleDirectionId, 'warm-editorial')
    assert.equal(second.assets[0]?.styleDirectionId, 'warm-editorial')
    assert.equal(second.learning.promptRuns, 2)
    assert.equal(second.learning.generationRuns, 2)
    assert.equal(second.learning.directionChoices, 1)
    assert.equal(second.usage.cloudCalls, 0)

    const manifest = JSON.parse(await readFile(join(directory, 'second-out', 'manifest.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, 4)
    assert.equal(manifest.providerMode, 'sharp')
    assert.equal(manifest.stylePlanningContext.preferredStyleDirectionId, 'warm-editorial')
    assert.equal(manifest.learning.promptRuns, 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
