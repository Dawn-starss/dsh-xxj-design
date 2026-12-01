import { readFile } from "node:fs/promises";

export type ComfyWorkflowNode = {
  class_type: string;
  inputs: Record<string, unknown>;
};

export type ComfyWorkflowDefinition = {
  meta: {
    id: string;
    version: number;
    purpose: string;
    checkpoint: string;
    denoise: number;
    steps: number;
    cfg: number;
    sampler: string;
    scheduler: string;
    maxGenerationPixels: number;
    bindings: {
      image: string;
      positive: string;
      negative: string;
      width: string;
      height: string;
      seed: string;
      denoise: string;
    };
    outputNodeId: string;
  };
  prompt: Record<string, ComfyWorkflowNode>;
};

export type ComfyWorkflowInput = {
  image: string;
  positive: string;
  negative?: string;
  seed?: number;
  width?: number;
  height?: number;
  denoise?: number;
};

function assertWorkflow(workflow: ComfyWorkflowDefinition): void {
  if (!workflow || !workflow.meta || !workflow.prompt || typeof workflow.prompt !== "object") {
    throw new Error("Invalid ComfyUI workflow: expected meta and prompt");
  }
  const { meta } = workflow;
  if (meta.id !== "product-fidelity-v1" || meta.version < 1) {
    throw new Error("Invalid product fidelity workflow metadata");
  }
  if (!Number.isFinite(meta.denoise) || meta.denoise < 0 || meta.denoise > 0.35) {
    throw new Error("Product fidelity denoise must be between 0 and 0.35");
  }
  if (!Number.isInteger(meta.steps) || meta.steps < 1 || meta.steps > 20) {
    throw new Error("Product fidelity steps must be between 1 and 20");
  }
  if (!Number.isInteger(meta.maxGenerationPixels) || meta.maxGenerationPixels < 4) {
    throw new Error("maxGenerationPixels must be an integer of at least 4");
  }
  const requiredNodes = new Set([
    ...Object.values(meta.bindings), meta.outputNodeId,
  ]);
  for (const id of requiredNodes) {
    const node = workflow.prompt[id];
    if (!node || typeof node.class_type !== "string" || !node.inputs || typeof node.inputs !== "object") {
      throw new Error(`Invalid ComfyUI workflow node: ${id}`);
    }
  }
}

export async function loadComfyWorkflow(path: string): Promise<ComfyWorkflowDefinition> {
  const workflow = JSON.parse(await readFile(path, "utf8")) as ComfyWorkflowDefinition;
  assertWorkflow(workflow);
  return workflow;
}

function assertDimension(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
}

export function generationSize(
  width: number,
  height: number,
  maxGenerationPixels = 1048576,
): { width: number; height: number } {
  assertDimension(width, "width");
  assertDimension(height, "height");
  assertDimension(maxGenerationPixels, "maxGenerationPixels");
  if (maxGenerationPixels < 4) {
    throw new Error("maxGenerationPixels must be at least 4");
  }
  const scale = Math.min(1, Math.sqrt(maxGenerationPixels / (width * height)));
  const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2);
  return { width: even(width * scale), height: even(height * scale) };
}

function nodeInputs(prompt: Record<string, ComfyWorkflowNode>, id: string): Record<string, unknown> {
  const node = prompt[id];
  if (!node) throw new Error(`Missing ComfyUI workflow node: ${id}`);
  return node.inputs;
}

export function buildComfyPrompt(
  workflow: ComfyWorkflowDefinition,
  input: ComfyWorkflowInput,
): Record<string, unknown> {
  assertWorkflow(workflow);
  if (typeof input.image !== "string" || input.image.trim() === "") {
    throw new Error("image is required");
  }
  if (typeof input.positive !== "string" || input.positive.trim() === "") {
    throw new Error("positive prompt is required");
  }
  const prompt = structuredClone(workflow.prompt);
  const { meta } = workflow;
  const widthNode = nodeInputs(prompt, meta.bindings.width);
  const heightNode = nodeInputs(prompt, meta.bindings.height);
  const size = generationSize(
    input.width ?? Number(widthNode.width),
    input.height ?? Number(heightNode.height),
    meta.maxGenerationPixels,
  );
  nodeInputs(prompt, meta.bindings.image).image = input.image;
  nodeInputs(prompt, meta.bindings.positive).text = input.positive;
  const negativeNode = nodeInputs(prompt, meta.bindings.negative);
  if (input.negative !== undefined) negativeNode.text = input.negative;
  widthNode.width = size.width;
  heightNode.height = size.height;
  const samplerNode = nodeInputs(prompt, meta.bindings.seed);
  if (input.seed !== undefined) {
    if (!Number.isInteger(input.seed) || input.seed < 0) throw new Error("seed must be a non-negative integer");
    samplerNode.seed = input.seed;
  }
  if (input.denoise !== undefined) {
    if (!Number.isFinite(input.denoise) || input.denoise < 0 || input.denoise > meta.denoise) {
      throw new Error(`denoise must be between 0 and ${meta.denoise}`);
    }
    samplerNode.denoise = input.denoise;
  }
  return prompt;
}
