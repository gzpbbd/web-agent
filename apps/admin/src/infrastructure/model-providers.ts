import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type {
  DiscoveredModelDto,
  DiscoverModelsInput,
  DiscoverModelsResultDto,
  ModelProviderPresetDto,
} from "@web-agent/contracts";

/**
 * 「添加模型」的厂商预设（config/model-providers.json）+ 模型列表发现。
 *
 * 预设只含公开信息（Base URL / 说明 / 默认上下文窗口 / 兜底模型）；API Key 永远由用户填、
 * 只在这次 discover 请求里用一下，不落库（落库的是用户提交创建模型时的那次 createModel）。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const PRESETS_FILE = path.join(ROOT, "config", "model-providers.json");

const presetSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  /** 自定义厂商（OpenAI 兼容）允许空串：由用户在表单里自己填。 */
  baseUrl: z.string().trim().max(300),
  hint: z.string().trim().max(200).default(""),
  keyUrl: z.string().url().optional(),
  defaultContextWindow: z.coerce.number().int().min(1000).max(20_000_000).default(128_000),
  /** 按模型 id 的上下文窗口（厂商 /models 不返回时用；v10）。 */
  modelContextWindows: z.record(z.coerce.number().int().min(1000).max(20_000_000)).optional(),
  models: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        contextWindow: z.coerce.number().int().min(1000).max(20_000_000).optional(),
      }),
    )
    .optional(),
});

const presetsFileSchema = z.object({ providers: z.array(presetSchema).min(1) });

let cachedPresets: ModelProviderPresetDto[] | null = null;

export function listModelProviders(): ModelProviderPresetDto[] {
  if (cachedPresets) return cachedPresets;
  const raw = JSON.parse(readFileSync(PRESETS_FILE, "utf8")) as unknown;
  const parsed = presetsFileSchema.parse(raw);
  cachedPresets = parsed.providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    hint: provider.hint,
    ...(provider.keyUrl ? { keyUrl: provider.keyUrl } : {}),
    defaultContextWindow: provider.defaultContextWindow,
    ...(provider.modelContextWindows ? { modelContextWindows: provider.modelContextWindows } : {}),
    ...(provider.models && provider.models.length > 0 ? { models: provider.models } : {}),
  }));
  return cachedPresets;
}

const DISCOVER_TIMEOUT_MS = 12_000;

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

/** 各家 /models 的返回不完全一致：数组、{data: []}、{models: []} 都兼容。 */
function extractModels(payload: unknown): DiscoveredModelDto[] {
  const record = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const list: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(record.data)
      ? record.data
      : Array.isArray(record.models)
        ? record.models
        : [];

  const models: DiscoveredModelDto[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        models.push({ id });
      }
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const rawId = entry.id ?? entry.model ?? entry.name;
    if (typeof rawId !== "string" || !rawId.trim()) continue;
    const id = rawId.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const rawName = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
    const rawContext = entry.context_window ?? entry.contextWindow ?? entry.context_length ?? entry.contextLength;
    const contextWindow =
      typeof rawContext === "number" && Number.isFinite(rawContext) && rawContext >= 1000
        ? Math.round(rawContext)
        : undefined;
    models.push({
      id,
      ...(rawName && rawName !== id ? { name: rawName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
    });
  }
  return models;
}

function errorDetail(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    const error = record.error;
    if (typeof error === "string" && error.trim()) return error.trim();
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) return message.trim();
    }
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
  }
  return fallback;
}

/**
 * 调厂商的 OpenAI 兼容 `GET {baseUrl}/models` 拉模型列表。
 * 失败不抛错：回退到预设列表（如有）并带上 error 文案，用户仍可以手动填模型 ID。
 */
export async function discoverProviderModels(input: DiscoverModelsInput): Promise<DiscoverModelsResultDto> {
  const preset = input.providerId
    ? listModelProviders().find((provider) => provider.id === input.providerId)
    : undefined;
  const fallback: DiscoveredModelDto[] = (preset?.models ?? []).map((model) => ({
    id: model.id,
    contextWindow:
      model.contextWindow ??
      preset?.modelContextWindows?.[model.id] ??
      preset?.defaultContextWindow,
  }));
  const fallbackResult = (error: string): DiscoverModelsResultDto => ({
    models: fallback,
    source: fallback.length > 0 ? "preset" : "none",
    error,
  });

  const baseUrl = normalizeBaseUrl(input.baseUrl);
  if (!baseUrl) return fallbackResult("请先填写 Base URL");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVER_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey}`, Accept: "application/json" },
      signal: controller.signal,
    });
    const text = await response.text();
    let payload: unknown = null;
    try {
      payload = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const detail = errorDetail(payload, text.slice(0, 160) || response.statusText || "请求失败");
      return fallbackResult(`接口返回 HTTP ${response.status}：${detail}`);
    }
    const models = extractModels(payload);
    if (models.length === 0) return fallbackResult("接口没有返回模型列表，请手动填写模型 ID");
    // v10：厂商没返回 context_window 时，按 厂商表 → 厂商默认值 补上（不同模型用各自的值）。
    for (const model of models) {
      if (!model.contextWindow) {
        const known = preset?.modelContextWindows?.[model.id] ?? preset?.defaultContextWindow;
        if (known) model.contextWindow = known;
      }
    }
    return { models, source: "live" };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    const detail = aborted
      ? `请求超时（${DISCOVER_TIMEOUT_MS / 1000} 秒）`
      : error instanceof Error
        ? error.message
        : String(error);
    return fallbackResult(`拉取模型列表失败：${detail}`);
  } finally {
    clearTimeout(timer);
  }
}
