import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import sharp from 'sharp'
import { sha256 } from '../core/hash.ts'
import { generationRequestSchema } from '../core/schemas.ts'
import { buildTextOverlay } from '../render/textLayers.ts'
import {
  buildComfyPrompt,
  generationSize,
  loadComfyWorkflow,
  type ComfyWorkflowDefinition,
  type ComfyWorkflowInput,
} from './comfyWorkflow.ts'
import type {
  GenerationRequest,
  GenerationResult,
  ImageProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
} from './types.ts'

export interface ComfyProviderOptions {
  baseUrl?: string | undefined
  workflowPath?: string | undefined
  outputDir: string
  requestTimeoutMs?: number | undefined
  pollIntervalMs?: number | undefined
  pollTimeoutMs?: number | undefined
  fetchImpl?: typeof fetch | undefined
  workflow?: string | ComfyWorkflowDefinition | undefined
}

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal)
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  return new Promise((resolveDelay, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveDelay()
    }, milliseconds)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(abortError(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function localBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('ComfyProvider baseUrl must be an absolute HTTP URL')
  }
  const hostname = url.hostname.toLowerCase()
  const loopback = hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
    || /^127(?:\.\d{1,3}){3}$/.test(hostname)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('ComfyProvider baseUrl must use HTTP or HTTPS')
  }
  if (!loopback) throw new Error('ComfyProvider is local-only; baseUrl must point to loopback')
  return url.toString().replace(/\/+$/, '')
}

function positiveTimeout(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback
  if (!Number.isFinite(result) || result <= 0) throw new Error(name + ' must be positive')
  return result
}

function imageType(filename: string): string {
  switch (extname(filename).toLowerCase()) {
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    default: return 'image/png'
  }
}

function historyOutput(history: JsonObject, promptId: string): { filename: string; subfolder: string; type: string } {
  const entry = object(history[promptId])
  const status = object(entry?.status)
  if (status?.status_str === 'error') {
    throw new Error('ComfyUI generation failed: ' + JSON.stringify(status.messages ?? status))
  }
  const outputs = entry?.outputs
  if (outputs === undefined || outputs === null) throw new Error('COMFY_PENDING')
  const outputNodes = Object.values(object(outputs) ?? {})
  for (const node of outputNodes) {
    const images = object(node)?.images
    if (!Array.isArray(images)) continue
    for (const candidate of images) {
      const image = object(candidate)
      const filename = text(image?.filename)
      if (!filename) continue
      return {
        filename,
        subfolder: text(image?.subfolder) ?? '',
        type: text(image?.type) ?? 'output',
      }
    }
  }
  throw new Error('ComfyUI history contained no output image')
}

export class ComfyProvider implements ImageProvider {
  readonly id = 'comfyui'
  readonly capabilities: ProviderCapabilities = {
    referenceImages: true,
    imageToImage: true,
    maskInpaint: false,
    textRendering: false,
    maxBatch: 1,
    supportedRatios: ['1:1', '4:5', '3:4', '16:9', '9:16'],
    localOnly: true,
  }

  private callCount = 0
  private readonly baseUrl: string
  private readonly outputDir: string
  private readonly requestTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly pollTimeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly workflowPath: string | undefined
  private readonly workflow: string | ComfyWorkflowDefinition | undefined

  constructor(options: ComfyProviderOptions) {
    this.baseUrl = localBaseUrl(options.baseUrl ?? 'http://127.0.0.1:8188')
    this.outputDir = resolve(options.outputDir)
    this.requestTimeoutMs = positiveTimeout(options.requestTimeoutMs, 30_000, 'requestTimeoutMs')
    this.pollIntervalMs = positiveTimeout(options.pollIntervalMs, 1_000, 'pollIntervalMs')
    this.pollTimeoutMs = positiveTimeout(options.pollTimeoutMs, 120_000, 'pollTimeoutMs')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.workflowPath = options.workflowPath
    this.workflow = options.workflow
  }

  private async withRequest<T>(signal: AbortSignal | undefined, operation: (requestSignal: AbortSignal) => Promise<T>): Promise<T> {
    throwIfAborted(signal)
    const controller = new AbortController()
    const onAbort = () => controller.abort(abortError(signal))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error('ComfyUI request timed out after ' + this.requestTimeoutMs + 'ms')), this.requestTimeoutMs)
    try {
      return await operation(controller.signal)
    } catch (error) {
      if (signal?.aborted) throw abortError(signal)
      if (controller.signal.aborted) throw controller.signal.reason
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private async responseError(response: Response): Promise<Error> {
    let detail = ''
    try { detail = (await response.text()).slice(0, 300) } catch { /* status remains useful */ }
    return new Error('ComfyUI HTTP ' + response.status + (detail ? ': ' + detail : ''))
  }

  private async requestJson(path: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const response = await this.withRequest(signal, (requestSignal) => this.fetchImpl(this.baseUrl + path, { ...init, signal: requestSignal }))
    if (!response.ok) throw await this.responseError(response)
    return await response.json()
  }

  private async workflowDefinition(): Promise<ComfyWorkflowDefinition> {
    if (typeof this.workflow === 'object') return this.workflow
    return await loadComfyWorkflow(this.workflow ?? this.workflowPath ?? 'workflows/comfyui/product-fidelity-v1.json')
  }

  async healthcheck(): Promise<ProviderHealth> {
    try {
      const response = await this.withRequest(undefined, (signal) => this.fetchImpl(this.baseUrl + '/system_stats', { method: 'GET', signal }))
      if (!response.ok) throw await this.responseError(response)
      return { ok: true, detail: 'ComfyUI local system_stats reachable' }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    const parsed = generationRequestSchema.parse(request)
    throwIfAborted(context.signal)
    if (parsed.providerId !== this.id) throw new Error('ComfyProvider only accepts providerId=comfyui')
    if (parsed.budget.allowCloud || parsed.budget.maxCloudCalls !== 0) {
      throw new Error('ComfyProvider requires a local-only budget: allowCloud=false and maxCloudCalls=0')
    }
    if (parsed.budget.maxTotalCalls < 1) throw new Error('Generation budget allows no total calls')
    if (parsed.sourceImages.length !== 1) throw new Error('ComfyProvider requires exactly one source image')
    if (parsed.assetSpec.role === 'white-background') throw new Error('ComfyProvider does not support white-background assets')

    const sourcePath = parsed.sourceImages[0]!
    const assetId = parsed.assetSpec.id
    if (!/^[A-Za-z0-9_-]+$/.test(assetId)) throw new Error('ComfyProvider asset id must be a safe filename')
    const source = await readFile(sourcePath)
    throwIfAborted(context.signal)
    const inputHash = sha256(source)
    const workflow = await this.workflowDefinition()
    const size = generationSize(parsed.assetSpec.width, parsed.assetSpec.height)
    const form = new FormData()
    form.append('image', new Blob([source], { type: imageType(sourcePath) }), basename(sourcePath))
    form.append('type', 'input')
    form.append('overwrite', 'true')

    this.callCount += 1
    const upload = await this.requestJson('/upload/image', { method: 'POST', body: form }, context.signal) as JsonObject
    const uploadedName = text(upload.name)
    if (!uploadedName) throw new Error('ComfyUI upload response did not contain an image name')
    const subfolder = text(upload.subfolder) ?? ''
    const image = subfolder ? subfolder.replace(/\/+$/, '') + '/' + uploadedName : uploadedName
    // The scene model must not render copy: all headline/subline pixels are added locally below.
    const positive = [
      parsed.prompt.positivePrompt.replace(/；用户文案：[^。]*/g, '').replace(/；副文案：[^。]*/g, ''),
      ...parsed.prompt.subjectLocks,
      'Do not render any text, letters, numbers, logo, watermark or price.',
    ].join('；')
    const negative = [parsed.prompt.negativePrompt, ...parsed.prompt.textExclusion, 'text', 'letters', 'logo', 'watermark'].join('，')
    const input: ComfyWorkflowInput = {
      image,
      positive,
      negative,
      seed: parsed.seed ?? 1,
      width: size.width,
      height: size.height,
    }
    const prompt = buildComfyPrompt(workflow, input)
    const queued = await this.requestJson('/prompt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    }, context.signal) as JsonObject
    const promptId = text(queued.prompt_id)
    if (!promptId) throw new Error('ComfyUI prompt response did not contain prompt_id')

    const deadline = Date.now() + this.pollTimeoutMs
    let output: { filename: string; subfolder: string; type: string } | undefined
    while (!output) {
      throwIfAborted(context.signal)
      if (Date.now() >= deadline) throw new Error('ComfyUI polling timed out after ' + this.pollTimeoutMs + 'ms')
      let history: JsonObject
      try {
        history = await this.requestJson('/history/' + encodeURIComponent(promptId), { method: 'GET' }, context.signal) as JsonObject
        output = historyOutput(history, promptId)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'COMFY_PENDING') throw error
      }
      if (!output) await delay(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())), context.signal)
    }

    const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder, type: output.type })
    const scene = await this.withRequest(context.signal, async (requestSignal) => {
      const response = await this.fetchImpl(this.baseUrl + '/view?' + query.toString(), { method: 'GET', signal: requestSignal })
      if (!response.ok) throw await this.responseError(response)
      return Buffer.from(await response.arrayBuffer())
    })
    throwIfAborted(context.signal)

    const assetsDir = resolve(this.outputDir, 'assets')
    await mkdir(assetsDir, { recursive: true })
    const scenePath = resolve(assetsDir, assetId + '-scene.png')
    const outputPath = resolve(assetsDir, assetId + '.png')
    await writeFile(scenePath, scene)
    const overlay = buildTextOverlay({
      width: parsed.assetSpec.width,
      height: parsed.assetSpec.height,
      role: parsed.assetSpec.role,
      ...(parsed.assetSpec.headline === undefined ? {} : { headline: parsed.assetSpec.headline }),
      ...(parsed.assetSpec.subline === undefined ? {} : { subline: parsed.assetSpec.subline }),
    })
    await sharp(scene)
      .resize(parsed.assetSpec.width, parsed.assetSpec.height, { fit: 'cover', position: 'attention' })
      .composite([{ input: overlay }])
      .png()
      .toFile(outputPath)

    return {
      assetId,
      providerId: this.id,
      workflowId: 'product-fidelity-v1',
      seed: parsed.seed ?? 1,
      outputPaths: [outputPath],
      editableLayers: ['headline', 'subline'],
      usage: { attempts: 1, successes: 1, cloudCalls: 0 },
      warnings: ['headline/subline 由本地 Sharp 后处理叠加；ComfyUI 仅生成无字场景图。'],
      provenance: {
        inputHashes: [inputHash],
        promptVersion: 'product-fidelity-v1',
        createdAt: (context.now?.() ?? new Date()).toISOString(),
      },
    }
  }

  getCallCount(): number {
    return this.callCount
  }
}
