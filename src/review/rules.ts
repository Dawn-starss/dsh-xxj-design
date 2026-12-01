import { stat } from 'node:fs/promises'
import sharp from 'sharp'
import { reviewReportSchema } from '../core/schemas.ts'
import type { AssetSpec, ReviewIssue, ReviewReport } from '../core/types.ts'

function addIssue(issues: ReviewIssue[], severity: ReviewIssue['severity'], code: string, message: string, assetId: string): void {
  issues.push({ severity, code, message, assetId })
}

export async function reviewAsset(assetSpec: AssetSpec, outputPath: string): Promise<ReviewReport> {
  const issues: ReviewIssue[] = []
  const [metadata, stats, fileStat] = await Promise.all([
    sharp(outputPath).metadata(),
    sharp(outputPath).stats(),
    stat(outputPath),
  ])
  if (metadata.width !== assetSpec.width || metadata.height !== assetSpec.height) {
    addIssue(issues, 'error', 'dimension-mismatch', '输出尺寸 ' + metadata.width + '×' + metadata.height + ' 与规划 ' + assetSpec.width + '×' + assetSpec.height + ' 不一致', assetSpec.id)
  }
  if (fileStat.size < 1024) addIssue(issues, 'error', 'file-too-small', '输出文件小于 1KB，可能为空图', assetSpec.id)
  const channelStats = stats.channels.map((channel) => channel.stdev)
  const maxStandardDeviation = channelStats.length > 0 ? Math.max(...channelStats) : 0
  if (maxStandardDeviation < 2) addIssue(issues, 'error', 'blank-image', '输出图像方差过低，疑似空白', assetSpec.id)

  if (assetSpec.role === 'white-background' && metadata.width && metadata.height) {
    const size = Math.min(20, metadata.width, metadata.height)
    const regions = [
      { left: 0, top: 0, width: size, height: size },
      { left: metadata.width - size, top: 0, width: size, height: size },
      { left: 0, top: metadata.height - size, width: size, height: size },
      { left: metadata.width - size, top: metadata.height - size, width: size, height: size },
    ]
    const cornerBuffers = await Promise.all(regions.map((region) => sharp(outputPath).extract(region).png().toBuffer()))
    const cornerStats = await Promise.all(cornerBuffers.map((buffer) => sharp(buffer).stats()))
    const cornersWhite = cornerStats.every((corner) => corner.channels.every((channel) => channel.mean > 245 && channel.stdev < 8))
    if (!cornersWhite) addIssue(issues, 'error', 'white-corner-failed', '白底图四角不是稳定纯白：' + cornerStats.map((corner) => corner.channels.map((channel) => ({ mean: Number(channel.mean.toFixed(2)), stdev: Number(channel.stdev.toFixed(2)) }))).map((channels) => JSON.stringify(channels)).join(' | '), assetSpec.id)
    addIssue(issues, 'info', 'white-background-manual-review', '仅验证纯白画布与尺寸；未进行商品分割，平台白底图合规性仍需人工复核', assetSpec.id)
  }

  const hasError = issues.some((issue) => issue.severity === 'error')
  const hasWarning = issues.some((issue) => issue.severity === 'warning')
  return reviewReportSchema.parse({
    status: hasError ? 'failed' : hasWarning ? 'needs-human' : 'passed',
    issues,
    checkedAt: new Date().toISOString(),
    reviewer: 'local-rules',
  })
}
