import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import type { AssetSpec } from '../src/core/types.ts'
import { assessSceneFusion, reviewAsset } from '../src/review/rules.ts'
import { compositeProductLayer, createSceneCanvas, resolveSceneRealism } from '../src/render/sceneCanvas.ts'

function assetSpec(overrides: Partial<AssetSpec> = {}): AssetSpec {
  return {
    id: 'asset_realism', kind: 'main', role: 'scene', salesTask: '场景展示',
    width: 160, height: 120, sourceImageId: 'img_1', requiredFacts: [], priority: 1,
    sceneVariant: {
      key: 'warm-linen-center', sceneId: 'warm-linen', sceneDirection: '暖色桌面',
      lightingDirection: '左侧柔光', compositionId: 'center', compositionDirection: '居中',
      productScale: 0.5, denoise: 0.8,
    },
    ...overrides,
  }
}

async function fixture(directory: string): Promise<string> {
  const sourcePath = join(directory, 'source.png')
  const product = await sharp({ create: { width: 80, height: 80, channels: 4, background: '#b82f35' } }).png().toBuffer()
  await sharp({ create: { width: 200, height: 200, channels: 4, background: '#ffffff' } })
    .composite([{ input: product, left: 60, top: 60 }]).png().toFile(sourcePath)
  return sourcePath
}

async function flatScene(directory: string, name = 'scene.png'): Promise<string> {
  const path = join(directory, name)
  const pixels = Buffer.alloc(160 * 120 * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const noise = ((offset / 4) % 7) - 3
    pixels[offset] = 244 + noise; pixels[offset + 1] = 244 + noise; pixels[offset + 2] = 244 + noise; pixels[offset + 3] = 255
  }
  await sharp(pixels, { raw: { width: 160, height: 120, channels: 4 } }).png().toFile(path)
  return path
}

test('default fusion changes only the scene while preserving every opaque product pixel', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-realism-default-'))
  try {
    const sourcePath = await fixture(directory)
    const canvas = await createSceneCanvas({ sourcePath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 })
    assert.equal(canvas.realism?.enabled, true)
    assert.deepEqual(JSON.parse(await readFile(canvas.productLayerPath + '.realism.json', 'utf8')), resolveSceneRealism())
    const scenePath = await flatScene(directory)
    const fusedPath = join(directory, 'fused.png')
    const legacyPath = join(directory, 'legacy.png')
    await compositeProductLayer({ scenePath, productLayerPath: canvas.productLayerPath, outputPath: fusedPath })
    await compositeProductLayer({ scenePath, productLayerPath: canvas.productLayerPath, outputPath: legacyPath, realism: { enabled: false } })
    const [product, fused, legacy, scene] = await Promise.all([
      sharp(canvas.productLayerPath).ensureAlpha().raw().toBuffer(),
      sharp(fusedPath).ensureAlpha().raw().toBuffer(),
      sharp(legacyPath).ensureAlpha().raw().toBuffer(),
      sharp(scenePath).ensureAlpha().raw().toBuffer(),
    ])
    let opaque = 0, changedBackground = 0
    for (let offset = 0; offset < product.length; offset += 4) {
      if (product[offset + 3] === 255) {
        assert.deepEqual([...fused.subarray(offset, offset + 4)], [...product.subarray(offset, offset + 4)])
        assert.deepEqual([...legacy.subarray(offset, offset + 4)], [...product.subarray(offset, offset + 4)])
        opaque++
      } else if (!legacy.subarray(offset, offset + 3).equals(scene.subarray(offset, offset + 3)) || legacy[offset + 3] !== scene[offset + 3]) {
        assert.fail('disabled fusion must retain the old plain-over compositing path')
      } else if (!fused.subarray(offset, offset + 3).equals(scene.subarray(offset, offset + 3))) changedBackground++
    }
    assert.ok(opaque > 2500)
    assert.ok(changedBackground > 20, 'shadow/AO/bleed must alter surrounding scene pixels')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('custom realism options persist and drive the unchanged composite call', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-realism-config-'))
  try {
    const sourcePath = await fixture(directory)
    const canvas = await createSceneCanvas({
      sourcePath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120,
      realism: { contactShadow: { opacity: 0.62, blur: 0.04, offsetY: 0.02 }, colorBleed: { strength: 0 } },
    })
    assert.equal(canvas.realism?.contactShadow.opacity, 0.62)
    assert.equal(canvas.realism?.contactShadow.blur, 0.04)
    const outputPath = join(directory, 'asset_realism.png')
    await compositeProductLayer({ scenePath: await flatScene(directory), productLayerPath: canvas.productLayerPath, outputPath })
    const metrics = await assessSceneFusion({ imagePath: outputPath, productLayerPath: canvas.productLayerPath })
    assert.ok(metrics.shadowPresence > 0.18, JSON.stringify(metrics))
    assert.equal(resolveSceneRealism({ enabled: false }).enabled, false)
    assert.throws(() => resolveSceneRealism({ contactShadow: { opacity: 1.1 } }), /between 0 and 1/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('fusion metrics detect a missing shadow, polluted edge and implausible scale', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-realism-metrics-'))
  try {
    const layerPath = join(directory, 'asset_realism-product-layer.png')
    await sharp({ create: { width: 160, height: 120, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: await sharp({ create: { width: 40, height: 50, channels: 4, background: '#b82f35' } }).png().toBuffer(), left: 60, top: 30 }]).png().toFile(layerPath)
    const scenePath = await flatScene(directory)
    const outputPath = join(directory, 'asset_realism.png')
    await compositeProductLayer({ scenePath, productLayerPath: layerPath, outputPath, realism: { enabled: false } })
    const plain = await assessSceneFusion({ imagePath: outputPath, productLayerPath: layerPath })
    assert.equal(plain.shadowPresence, 0)
    assert.ok(plain.edgePollution < 0.1, JSON.stringify(plain))
    assert.equal(plain.scaleReasonableness, 1)
    const report = await reviewAsset(assetSpec(), outputPath)
    assert.equal(report.status, 'needs-human')
    assert.ok(report.issues.some((issue) => issue.code === 'scene-shadow-missing'))
    assert.ok(report.issues.some((issue) => issue.code === 'scene-fusion-metrics'))

    await compositeProductLayer({ scenePath, productLayerPath: layerPath, outputPath })
    const fused = await assessSceneFusion({ imagePath: outputPath, productLayerPath: layerPath })
    assert.ok(fused.shadowPresence > plain.shadowPresence)

    const pollutedLayer = join(directory, 'polluted.png')
    const pollutedPixels = Buffer.alloc(160 * 120 * 4)
    for (let y = 30; y < 80; y++) for (let x = 60; x < 100; x++) {
      const offset = (y * 160 + x) * 4
      pollutedPixels[offset] = 244; pollutedPixels[offset + 1] = 244; pollutedPixels[offset + 2] = 244; pollutedPixels[offset + 3] = 128
    }
    await sharp(pollutedPixels, { raw: { width: 160, height: 120, channels: 4 } }).png().toFile(pollutedLayer)
    const pollutedOutput = join(directory, 'polluted-output.png')
    await compositeProductLayer({ scenePath, productLayerPath: pollutedLayer, outputPath: pollutedOutput, realism: { enabled: false } })
    const polluted = await assessSceneFusion({ imagePath: pollutedOutput, productLayerPath: pollutedLayer })
    assert.ok(polluted.edgePollution > 0.35, JSON.stringify(polluted))

    const hugeLayer = join(directory, 'huge.png')
    await sharp({ create: { width: 160, height: 120, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: await sharp({ create: { width: 150, height: 110, channels: 4, background: '#b82f35' } }).png().toBuffer(), left: 5, top: 5 }]).png().toFile(hugeLayer)
    const hugeOutput = join(directory, 'huge-output.png')
    await compositeProductLayer({ scenePath, productLayerPath: hugeLayer, outputPath: hugeOutput, realism: { enabled: false } })
    const huge = await assessSceneFusion({ imagePath: hugeOutput, productLayerPath: hugeLayer })
    assert.ok(huge.scaleReasonableness < 0.55, JSON.stringify(huge))
    const missingReference = await reviewAsset(assetSpec({ id: 'asset_missing_reference' }), outputPath)
    assert.equal(missingReference.status, 'needs-human')
    assert.ok(missingReference.issues.some((issue) => issue.code === 'scene-fusion-reference-missing'))
  } finally { await rm(directory, { recursive: true, force: true }) }
})
