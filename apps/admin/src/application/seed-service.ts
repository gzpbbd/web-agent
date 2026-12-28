import type { AdminStore } from "../infrastructure/admin-store.ts";
import { modelRowId, type CatalogProvider } from "../infrastructure/model-catalog.ts";
import { hashPassword } from "../domain/password.ts";

/** 种子账号的默认密码（仅本地开发 / 开源演示用，登录页会提示）。 */
export const SEED_PASSWORD = "webagent123";

export const SEED_USERS = [
  { id: "usr_alice", username: "alice", displayName: "Alice" },
  { id: "usr_bob", username: "bob", displayName: "Bob" },
] as const;

/**
 * First version has exactly two local accounts. Each account gets one row per
 * model declared in config/providers.json, pointing at that provider's
 * OpenAI-compatible endpoint and key. Re-running this on boot keeps the rows
 * in sync with the config file and the environment.
 */
export async function seedAccounts(
  store: AdminStore,
  providers: CatalogProvider[],
): Promise<void> {
  for (const user of SEED_USERS) {
    await store.upsertSeedUser({
      ...user,
      email: `${user.username}@web-agent.local`,
      passwordHash: hashPassword(SEED_PASSWORD),
    });
    for (const provider of providers) {
      for (const model of provider.models) {
        await store.upsertUserModel({
          id: modelRowId(user.username, provider.id, model.id),
          userId: user.id,
          provider: provider.id === "glm" ? "bigmodel-coding" : provider.id,
          name: model.name,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          model: model.id,
          contextWindow: model.contextWindow ?? 128_000,
        });
      }
    }
  }
}
