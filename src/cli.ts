import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { runSharpPipeline } from './agent/orchestrator.ts'
import type { SharpPipelineInput } from './agent/orchestrator.ts'
import { publishInputFileSchema } from './core/schemas.ts'
import { analyzeProductImage } from './product/imageAnalysis.ts'

const { values } = parseArgs({
  options: {
    image: { type: 'string' },
    category: { type: 'string' },
    out: { type: 'string' },
    product: { type: 'string' },
    headline: { type: 'string' },
    subline: { type: 'string' },
    'main-count': { type: 'string' },
    'detail-count': { type: 'string' },
    'publish-input': { type: 'string' },
    'data-dir': { type: 'string' },
    database: { type: 'string' },
    'no-learning': { type: 'boolean' },
    'direction-choice': { type: 'string' },
    'style-feedback': { type: 'string' },
    analyze: { type: 'boolean' },
  },
})

function parseDirectionChoice(value: string | undefined): SharpPipelineInput['directionChoice'] {
  if (!value) return undefined
  const parsed: unknown = JSON.parse(value)
  if (typeof parsed !== 'object' || parsed === null) throw new Error('--direction-choice must be a JSON object')
  const record = parsed as Record<string, unknown>
  if (typeof record.candidateId !== 'string' || typeof record.selected !== 'boolean') {
    throw new Error('--direction-choice requires candidateId:string and selected:boolean')
  }
  if (record.feedback !== undefined && typeof record.feedback !== 'string') {
    throw new Error('--direction-choice feedback must be a string')
  }
  return {
    candidateId: record.candidateId,
    selected: record.selected,
    ...(typeof record.feedback === 'string' ? { feedback: record.feedback } : {}),
  }
}

function parseStyleFeedback(value: string | undefined): SharpPipelineInput['styleFeedback'] {
  if (!value) return undefined
  const parsed: unknown = JSON.parse(value)
  if (typeof parsed !== 'object' || parsed === null) throw new Error('--style-feedback must be a JSON object')
  const record = parsed as Record<string, unknown>
  if (typeof record.assetId !== 'string' || typeof record.styleId !== 'string') {
    throw new Error('--style-feedback requires assetId:string and styleId:string')
  }
  if (record.outcome !== 'accepted' && record.outcome !== 'rejected' && record.outcome !== 'needs-work') {
    throw new Error('--style-feedback outcome must be accepted, rejected, or needs-work')
  }
  if (record.score !== undefined && (typeof record.score !== 'number' || !Number.isFinite(record.score))) {
    throw new Error('--style-feedback score must be a finite number')
  }
  if (record.note !== undefined && typeof record.note !== 'string') {
    throw new Error('--style-feedback note must be a string')
  }
  return {
    assetId: record.assetId,
    styleId: record.styleId,
    outcome: record.outcome,
    ...(typeof record.score === 'number' ? { score: record.score } : {}),
    ...(typeof record.note === 'string' ? { note: record.note } : {}),
  }
}

const image = typeof values.image === 'string' ? values.image : undefined
if (!image) {
  console.error('Usage: npm run cli -- --image <path> [--category <id>] --out <dir> [--publish-input <publish.json>] [--headline <text>] [--subline <text>]')
  console.error('       npm run cli -- --image <path> --analyze')
  process.exitCode = 1
} else if (values.analyze) {
  try {
    const analysis = await analyzeProductImage({ imagePath: image })
    console.log(JSON.stringify(analysis, null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
} else {
  const out = typeof values.out === 'string' ? values.out : undefined
  if (!out) {
    console.error('Missing --out <dir>')
    process.exitCode = 1
  } else {
    try {
      const mainCount = typeof values['main-count'] === 'string' ? Number(values['main-count']) : undefined
      const detailCount = typeof values['detail-count'] === 'string' ? Number(values['detail-count']) : undefined
      const publishInputPath = typeof values['publish-input'] === 'string' ? values['publish-input'] : undefined
      const publishInput = publishInputPath
        ? publishInputFileSchema.parse(JSON.parse(await readFile(publishInputPath, 'utf8')))
        : undefined
      const directionChoice = parseDirectionChoice(typeof values['direction-choice'] === 'string' ? values['direction-choice'] : undefined)
      const styleFeedback = parseStyleFeedback(typeof values['style-feedback'] === 'string' ? values['style-feedback'] : undefined)
      const result = await runSharpPipeline({
        imagePath: image,
        outputDir: out,
        ...(typeof values.category === 'string' ? { categoryId: values.category } : {}),
        ...(typeof values.product === 'string' ? { productId: values.product } : {}),
        ...(typeof values.headline === 'string' ? { headline: values.headline } : {}),
        ...(typeof values.subline === 'string' ? { subline: values.subline } : {}),
        ...(mainCount !== undefined ? { mainCount } : {}),
        ...(detailCount !== undefined ? { detailCount } : {}),
        ...(publishInput ? { publishInput } : {}),
        ...(typeof values['data-dir'] === 'string' ? { dataDir: values['data-dir'] } : {}),
        ...(typeof values.database === 'string' ? { databasePath: values.database } : {}),
        ...(values['no-learning'] ? { learningEnabled: false } : {}),
        ...(directionChoice ? { directionChoice } : {}),
        ...(styleFeedback ? { styleFeedback } : {}),
      })
      const failed = result.reviews.filter((review) => review.status === 'failed').length
      console.log(JSON.stringify({
        outputDir: result.outputDir,
        category: result.categoryProfile.categoryId,
        assetCount: result.assets.length,
        reviewPassed: result.reviews.filter((review) => review.status === 'passed').length,
        reviewFailed: failed,
        cloudCalls: result.usage.cloudCalls,
        providerCalls: result.usage.providerCalls,
        stylePlanningContext: result.stylePlanningContext,
        learning: result.learning,
        publishPreflight: {
          status: result.publishPreflight.status,
          canAutoPublish: result.publishPreflight.canAutoPublish,
          importantAttributes: result.publishPreflight.importantAttributeChecks.length,
          skuClassifications: result.publishPreflight.skuClassificationChecks.length,
          requiredFields: result.publishPreflight.requiredFieldChecks.length,
          assets: result.publishPreflight.assetChecks.length,
          logistics: result.publishPreflight.logisticsChecks.length,
        },
      }, null, 2))
      if (failed > 0 || result.publishPreflight.status === 'failed') process.exitCode = 1
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  }
}
