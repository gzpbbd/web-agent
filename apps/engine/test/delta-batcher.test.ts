import assert from "node:assert/strict";
import { test } from "node:test";
import { DeltaBatcher } from "../src/application/delta-batcher.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("flushes when the buffer reaches maxChars", async () => {
  const writes: string[] = [];
  const batcher = new DeltaBatcher({
    intervalMs: 1000,
    maxChars: 5,
    write: async (delta) => {
      writes.push(delta);
    },
  });
  await batcher.push("ab");
  await batcher.push("cd");
  assert.deepEqual(writes, []);
  await batcher.push("e");
  assert.deepEqual(writes, ["abcde"]);
  await batcher.dispose();
});

test("flushes on the interval even when maxChars is not reached", async () => {
  const writes: string[] = [];
  const batcher = new DeltaBatcher({
    intervalMs: 10,
    maxChars: 1000,
    write: async (delta) => {
      writes.push(delta);
    },
  });
  await batcher.push("a");
  await sleep(40);
  assert.deepEqual(writes, ["a"]);
  await batcher.dispose();
});

test("keeps write order across flushes", async () => {
  const writes: string[] = [];
  const batcher = new DeltaBatcher({
    intervalMs: 1000,
    maxChars: 1000,
    write: async (delta) => {
      writes.push(delta);
    },
  });
  await batcher.push("a");
  await batcher.flush();
  await batcher.push("b");
  await batcher.flush();
  assert.deepEqual(writes, ["a", "b"]);
  await batcher.dispose();
});

test("surfaces a write failure to the next awaited flush", async () => {
  const failure = new Error("db down");
  const batcher = new DeltaBatcher({
    intervalMs: 1000,
    maxChars: 100,
    write: async () => {
      throw failure;
    },
  });
  await batcher.push("a");
  await assert.rejects(batcher.flush(), failure);
  await assert.rejects(batcher.flush(), failure);
  await batcher.dispose();
});

test("dispose cancels the timer without writing", async () => {
  const writes: string[] = [];
  const batcher = new DeltaBatcher({
    intervalMs: 10,
    maxChars: 1000,
    write: async (delta) => {
      writes.push(delta);
    },
  });
  await batcher.push("a");
  await batcher.dispose();
  await sleep(40);
  assert.deepEqual(writes, []);
});
