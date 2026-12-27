import type { DiscoveredModelDto, ModelProviderPresetDto } from "@web-agent/contracts";

/** 选中一个模型后，表单里「显示名称 / 上下文窗口」的默认值。 */
export function describeModelChoice(
  model: DiscoveredModelDto,
  preset: ModelProviderPresetDto | null,
): { name: string; contextWindow: number } {
  const name = model.name?.trim() || model.id;
  const contextWindow = model.contextWindow ?? preset?.defaultContextWindow ?? 128_000;
  return { name, contextWindow };
}

/** 模型列表筛选：按 id / 展示名做大小写不敏感的子串匹配（OpenRouter 这类会返回几百个）。 */
export function filterDiscoveredModels(models: DiscoveredModelDto[], query: string): DiscoveredModelDto[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  return models.filter(
    (model) => model.id.toLowerCase().includes(q) || (model.name ?? "").toLowerCase().includes(q),
  );
}

/** 上下文窗口的紧凑写法：1,048,576 → 1M，128,000 → 128K。 */
export function compactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(Math.round(tokens));
}
