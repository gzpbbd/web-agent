import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const DEFAULT_CATALOG_FILE = path.join(ROOT, "config", "providers.json");

const catalogModelSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  contextWindow: z.coerce.number().int().positive().optional(),
});

const catalogProviderSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-]*$/i, "provider id 只能使用字母、数字和 -"),
  name: z.string().trim().min(1),
  baseUrl: z.string().url(),
  apiKeyEnv: z.string().trim().min(1),
  models: z.array(catalogModelSchema).min(1),
});

const catalogSchema = z.object({
  providers: z.array(catalogProviderSchema).min(1),
});

export interface CatalogModel {
  id: string;
  name: string;
  contextWindow?: number;
}

export interface CatalogProvider {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models: CatalogModel[];
}

export interface LoadModelCatalogOptions {
  file?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

/**
 * Reads config/providers.json and resolves each provider's API key from the
 * environment. The committed file never contains secrets; `apiKeyEnv` is the
 * name of the variable that holds the key.
 *
 * A provider whose key is missing is skipped instead of failing the process,
 * so a fresh clone can start with only one working provider.
 */
export function loadModelCatalog(options: LoadModelCatalogOptions = {}): CatalogProvider[] {
  const file = options.file ?? DEFAULT_CATALOG_FILE;
  const env = options.env ?? process.env;
  const log = options.log ?? (() => undefined);

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `无法读取模型配置 ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const catalog = catalogSchema.parse(parsed);
  const providers: CatalogProvider[] = [];
  for (const provider of catalog.providers) {
    const apiKey = env[provider.apiKeyEnv]?.trim() ?? "";
    if (!apiKey) {
      log(`[admin] provider "${provider.id}" skipped: ${provider.apiKeyEnv} 未配置`);
      continue;
    }
    providers.push({
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKey,
      models: provider.models,
    });
  }

  if (providers.length === 0) {
    const expected = catalog.providers.map((provider) => provider.apiKeyEnv).join(" 或 ");
    throw new Error(
      `config/providers.json 里没有任何 provider 拿到 API key；请至少配置 ${expected}`,
    );
  }
  return providers;
}

/** Stable row id for a seeded model, e.g. mdl_alice_glm_glm-5-2. */
export function modelRowId(username: string, providerId: string, modelId: string): string {
  const slug = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  return `mdl_${slug(username)}_${slug(providerId)}_${slug(modelId)}`;
}
