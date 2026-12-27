import assert from "node:assert/strict";
import { test } from "node:test";
import type { DiscoveredModelDto, ModelProviderPresetDto } from "@web-agent/contracts";
import { compactTokens, describeModelChoice, filterDiscoveredModels } from "../src/lib/models.ts";

const preset: ModelProviderPresetDto = {
  id: "bigmodel-coding",
  name: "智谱 GLM Coding Plan",
  baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
  hint: "",
  defaultContextWindow: 1_000_000,
};

const models: DiscoveredModelDto[] = [
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: 1_048_576 },
  { id: "glm-5.4" },
  { id: "Qwen3-Coder", name: "Qwen3 Coder" },
];

test("describeModelChoice prefers the provider display name and falls back to preset defaults", () => {
  assert.deepEqual(describeModelChoice(models[0]!, preset), { name: "DeepSeek-V4.1-Flash", contextWindow: 1_048_576 });
  assert.deepEqual(describeModelChoice(models[1]!, preset), { name: "glm-5.4", contextWindow: 1_000_000 });
  assert.deepEqual(describeModelChoice({ id: "x" }, null), { name: "x", contextWindow: 128_000 });
});

test("filterDiscoveredModels matches id or name case-insensitively and trims the query", () => {
  assert.deepEqual(filterDiscoveredModels(models, "  ").length, 3);
  assert.deepEqual(filterDiscoveredModels(models, "GLM").map((m) => m.id), ["glm-5.4"]);
  assert.deepEqual(filterDiscoveredModels(models, "coder").map((m) => m.id), ["Qwen3-Coder"]);
  assert.deepEqual(filterDiscoveredModels(models, "deepseek-v4").map((m) => m.id), ["deepseek-flash"]);
  assert.deepEqual(filterDiscoveredModels(models, "nothing"), []);
});

test("compactTokens renders M / K suffixes", () => {
  assert.equal(compactTokens(1_048_576), "1M");
  assert.equal(compactTokens(1_000_000), "1M");
  assert.equal(compactTokens(128_000), "128K");
  assert.equal(compactTokens(32_768), "33K");
  assert.equal(compactTokens(512), "512");
  assert.equal(compactTokens(0), "");
});
