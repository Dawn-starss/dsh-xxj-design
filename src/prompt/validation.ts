import { structuredPromptSchema } from '../core/schemas.ts'
import type { PromptBuildInput, PromptValidationIssue, PromptValidationResult } from './types.ts'
import type { StructuredPrompt } from '../core/types.ts'
import { unique } from './local.ts'

export function validatePromptFacts(
  input: PromptBuildInput, prompt: StructuredPrompt, now: Date = new Date(),
): PromptValidationResult {
  const issues: PromptValidationIssue[] = []
  const schema = structuredPromptSchema.safeParse(prompt)
  if (!schema.success) {
    for (const issue of schema.error.issues) {
      issues.push({ severity: 'error', code: 'PROMPT_SCHEMA_INVALID', message: issue.message,
        field: issue.path.join('.') })
    }
    return { valid: false, issues, checkedFactKeys: [], checkedAt: now.toISOString() }
  }
  if (!input.assetSpec.sceneVariant) {
    for (const [field, copy] of [['headline', input.userCopy?.headline ?? input.assetSpec.headline], ['subline', input.userCopy?.subline ?? input.assetSpec.subline]] as const) {
      if (copy && !prompt.positivePrompt.includes(copy)) {
        issues.push({ severity: 'error', code: 'USER_COPY_MISSING', message: '用户文案未保留：' + field, field: 'positivePrompt' })
      }
    }
  }
  const facts = input.productFacts.facts
  const usable = facts.filter((fact) => fact.source !== 'inferred' && fact.confidence !== 'low' && !fact.requiresUserConfirmation)
  const lockByKey = new Map(usable.map((fact) => [fact.key, fact.key + ': ' + fact.value]))
  for (const key of input.assetSpec.requiredFacts) {
    const fact = facts.find((item) => item.key === key)
    if (!fact) {
      issues.push({ severity: 'error', code: 'REQUIRED_FACT_MISSING', message: '缺少角色必需事实：' + key, field: key })
    } else if (fact.source === 'inferred' || fact.confidence === 'low' || fact.requiresUserConfirmation) {
      issues.push({ severity: 'error', code: 'REQUIRED_FACT_UNCONFIRMED', message: '角色必需事实未确认：' + key, field: key })
    } else if (!prompt.subjectLocks.includes(lockByKey.get(key)!)) {
      issues.push({ severity: 'error', code: 'FACT_LOCK_MISSING', message: '商品事实锁缺失：' + key, field: 'subjectLocks' })
    }
  }
  for (const fact of usable) {
    if (!prompt.subjectLocks.includes(fact.key + ': ' + fact.value)) {
      issues.push({ severity: 'error', code: 'FACT_LOCK_MISSING', message: '商品事实锁缺失：' + fact.key, field: 'subjectLocks' })
    }
  }
  for (const lock of prompt.subjectLocks) {
    if (lock !== '商品像素必须来自上传原图，不抠图、不重绘、不改变商品形态与颜色' &&
        !usable.some((fact) => lock === fact.key + ': ' + fact.value)) {
      issues.push({ severity: 'error', code: 'UNSUPPORTED_SUBJECT_LOCK', message: '商品锁含无依据内容：' + lock, field: 'subjectLocks' })
    }
  }
  const proseFields: Array<[string, string]> = [
    ['positivePrompt', prompt.positivePrompt], ['negativePrompt', prompt.negativePrompt],
    ['sceneBrief', prompt.sceneBrief], ['lightingBrief', prompt.lightingBrief],
    ['compositionBrief', prompt.compositionBrief], ['colorBrief', prompt.colorBrief],
  ]
  const approvedText = unique([
    ...usable.map((fact) => fact.value), ...input.productFacts.observedVisuals, '5%',
  ]).join('\n').toLocaleLowerCase()
  const categoryTerms = unique([...input.categoryProfile.materialTerms, ...input.categoryProfile.craftTerms])
  for (const [field, text] of proseFields) {
    if (field === 'negativePrompt') continue
    const normalized = text.toLocaleLowerCase()
    for (const term of categoryTerms) {
      const needle = term.trim().toLocaleLowerCase()
      if (needle && normalized.includes(needle) && !approvedText.includes(needle)) {
        issues.push({ severity: 'error', code: 'UNCONFIRMED_CATEGORY_TERM', message: '提示词含未确认类目术语：' + term, field })
      }
    }
    for (const match of text.matchAll(/\d+(?:\.\d+)?\s*(?:cm|mm|kg|g|ml|l|ct|克拉|英寸|%|％|瓦|小时)/gi)) {
      if (!approvedText.includes(match[0].replace(/\s+/g, '').toLocaleLowerCase()) &&
          !approvedText.includes(match[0].toLocaleLowerCase())) {
        issues.push({ severity: 'error', code: 'UNSUPPORTED_NUMERIC_CLAIM', message: '提示词含无依据数值：' + match[0], field })
      }
    }
  }
  const forbidden = unique([...input.categoryProfile.prohibitedClaims, ...input.productFacts.forbiddenClaims])
  for (const [field, text] of proseFields) {
    const normalized = text.toLocaleLowerCase()
    for (const claim of forbidden) {
      if (claim.trim() && normalized.includes(claim.trim().toLocaleLowerCase())) {
        // Negative prompts must be able to name the excluded claim.
        if (field === 'negativePrompt') continue
        issues.push({ severity: 'error', code: 'FORBIDDEN_CLAIM_IN_PROMPT', message: '提示词含禁用宣称：' + claim, field })
      }
    }
  }
  return { valid: issues.length === 0, issues, checkedFactKeys: usable.map((fact) => fact.key), checkedAt: now.toISOString() }
}
