import assert from "node:assert/strict";
import { test } from "node:test";
import type { DbPool } from "@web-agent/database";
import {
  HttpLogRecorder,
  redactHeaders,
  truncateBody,
} from "../src/infrastructure/logging/http-log.ts";

test("redactHeaders masks credential headers case-insensitively", () => {
  const headers = redactHeaders({
    Authorization: "Bearer secret",
    "X-API-Key": "k",
    cookie: "a=b",
    "content-type": "application/json",
  });
  assert.equal(headers.Authorization, "[redacted]");
  assert.equal(headers["X-API-Key"], "[redacted]");
  assert.equal(headers.cookie, "[redacted]");
  assert.equal(headers["content-type"], "application/json");
});

test("truncateBody keeps a prefix and flags truncation", () => {
  assert.deepEqual(truncateBody("hello", 10), { text: "hello", truncated: false });
  assert.deepEqual(truncateBody("hello world", 5), { text: "hello", truncated: true });
});

test("recorder is a no-op when disabled", async () => {
  let calls = 0;
  const pool = {
    query: async () => {
      calls += 1;
      return { rowCount: 0, rows: [] };
    },
  } as unknown as DbPool;
  const recorder = new HttpLogRecorder({ pool, enabled: false, maxBodyChars: 100 });
  recorder.record({ method: "POST", url: "http://x", requestHeaders: {}, requestBody: "a" });
  await recorder.flush();
  assert.equal(calls, 0);
  assert.equal(recorder.isEnabled, false);
});

test("recorder batches entries into one insert and reports stats", async () => {
  const calls: Array<[unknown, unknown]> = [];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push([sql, params]);
      return { rowCount: 1, rows: [] };
    },
  } as unknown as DbPool;
  const recorder = new HttpLogRecorder({
    pool,
    enabled: true,
    maxBodyChars: 100,
    batchSize: 2,
    flushIntervalMs: 1000,
  });
  recorder.record({ method: "POST", url: "http://x", requestHeaders: {}, requestBody: "a" });
  recorder.record({ method: "POST", url: "http://x", requestHeaders: {}, requestBody: "b" });
  await recorder.flush();
  assert.equal(calls.length, 1);
  assert.match(String(calls[0]![0]), /INSERT INTO infra_http_logs/);
  assert.equal(recorder.stats.written, 2);
  assert.equal(recorder.stats.queued, 0);
});

test("recorder drops the oldest entry when the queue is full", async () => {
  const pool = {
    query: async () => ({ rowCount: 1, rows: [] }),
  } as unknown as DbPool;
  const recorder = new HttpLogRecorder({
    pool,
    enabled: true,
    maxBodyChars: 100,
    queueLimit: 2,
    batchSize: 100,
    flushIntervalMs: 1000,
  });
  recorder.record({ method: "POST", url: "http://x/1", requestHeaders: {}, requestBody: null });
  recorder.record({ method: "POST", url: "http://x/2", requestHeaders: {}, requestBody: null });
  recorder.record({ method: "POST", url: "http://x/3", requestHeaders: {}, requestBody: null });
  assert.equal(recorder.stats.dropped, 1);
  await recorder.close();
  assert.equal(recorder.stats.written, 2);
});

test("recorder bounds queued body characters, not just the entry count", async () => {
  const pool = {
    query: async () => ({ rowCount: 1, rows: [] }),
  } as unknown as DbPool;
  const recorder = new HttpLogRecorder({
    pool,
    enabled: true,
    maxBodyChars: 100,
    queueMaxChars: 10,
    batchSize: 100,
    flushIntervalMs: 1000,
  });
  // 6 + 6 chars > 10: the oldest entry is dropped, the newest one is kept.
  recorder.record({ method: "POST", url: "http://x/1", requestHeaders: {}, requestBody: "123456" });
  recorder.record({ method: "POST", url: "http://x/2", requestHeaders: {}, requestBody: "123456" });
  assert.equal(recorder.stats.dropped, 1);
  assert.equal(recorder.stats.queued, 1);
  await recorder.close();
  assert.equal(recorder.stats.written, 1);
});

test("prune deletes in batches until the backlog is gone, even when logging is off", async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let remaining = 1200;
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params: params ?? [] });
      const removed = Math.min(Number(params?.[1] ?? 0), remaining);
      remaining -= removed;
      return { rowCount: removed, rows: [] };
    },
  } as unknown as DbPool;
  const recorder = new HttpLogRecorder({ pool, enabled: false, maxBodyChars: 100 });

  assert.equal(await recorder.prune(0), 0);
  assert.equal(calls.length, 0);

  assert.equal(await recorder.prune(3), 1200);
  assert.equal(calls.length, 3);
  assert.match(calls[0]!.sql, /ORDER BY created_at/);
  assert.deepEqual(calls[0]!.params, [3, 500]);
});
