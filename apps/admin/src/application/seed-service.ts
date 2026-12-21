import type { AdminStore } from "../infrastructure/admin-store.ts";

export interface SeedConfig {
  deepseekApiKey: string;
  deepseekBaseUrl: string;
  deepseekModel: string;
  deepseekModelLabel: string;
}

export const SEED_USERS = [
  { id: "usr_alice", username: "alice", displayName: "Alice" },
  { id: "usr_bob", username: "bob", displayName: "Bob" },
] as const;

/**
 * First version has exactly two local accounts. Each account gets its own
 * model row pointing at the same DeepSeek key / v4.1 Flash config from .env.
 * Re-running this on boot keeps the model rows in sync with .env.
 */
export async function seedAccounts(store: AdminStore, config: SeedConfig): Promise<void> {
  for (const user of SEED_USERS) {
    await store.upsertSeedUser(user);
    await store.upsertUserModel({
      id: `mdl_${user.username}_deepseek`,
      userId: user.id,
      name: config.deepseekModelLabel,
      baseUrl: config.deepseekBaseUrl,
      apiKey: config.deepseekApiKey,
      model: config.deepseekModel,
    });
  }
}
