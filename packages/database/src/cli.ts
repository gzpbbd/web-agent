import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, migrate } from "./index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const envFile = path.join(ROOT, ".env");
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

const databaseUrl =
  process.env.DATABASE_URL ??
  "postgresql://webagent:webagent@127.0.0.1:5432/webagent";

const pool = createPool(databaseUrl, { max: 2, applicationName: "web-agent-migrate" });
try {
  const result = await migrate(pool, { logger: (line) => console.log(`[db] ${line}`) });
  console.log(
    `[db] migrations up to date (applied: ${result.applied.length}, skipped: ${result.skipped.length})`,
  );
} finally {
  await pool.end();
}
