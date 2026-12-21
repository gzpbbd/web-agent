import pg from "pg";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { Pool } = pg;

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export interface CreatePoolOptions {
  max?: number;
  applicationName?: string;
}

export function createPool(databaseUrl: string, options: CreatePoolOptions = {}): DbPool {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: options.max ?? 10,
    application_name: options.applicationName ?? "web-agent",
  });
  pool.on("error", (error) => {
    // A broken idle connection must never crash a long-running service.
    console.error("[database] idle client error:", error);
  });
  return pool;
}

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "migrations",
);

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Applies every *.sql file exactly once. A PostgreSQL advisory lock makes this
 * safe when the admin and engine processes start at the same time.
 */
export async function migrate(
  pool: DbPool,
  options: { logger?: (line: string) => void } = {},
): Promise<MigrationResult> {
  const log = options.logger ?? (() => undefined);
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('web-agent:migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS infra_schema_migrations (
        name        text PRIMARY KEY,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )
    `);

    const appliedRows = await client.query<{ name: string }>(
      "SELECT name FROM infra_schema_migrations",
    );
    const alreadyApplied = new Set(appliedRows.rows.map((row) => row.name));
    const files = (await readdir(MIGRATIONS_DIR))
      .filter((name) => name.endsWith(".sql"))
      .sort();

    const result: MigrationResult = { applied: [], skipped: [] };
    for (const file of files) {
      if (alreadyApplied.has(file)) {
        result.skipped.push(file);
        continue;
      }
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO infra_schema_migrations (name) VALUES ($1)",
          [file],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      result.applied.push(file);
      log(`applied migration ${file}`);
    }
    return result;
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(hashtext('web-agent:migrations'))");
    } catch {
      // The connection may already be gone.
    }
    client.release();
  }
}
