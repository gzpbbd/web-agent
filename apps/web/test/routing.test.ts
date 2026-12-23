import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConversationPath, parseConversationPath } from "../src/lib/routing.ts";

test("parseConversationPath accepts /c/:id and rejects everything else", () => {
  assert.equal(parseConversationPath("/c/abc-123"), "abc-123");
  assert.equal(parseConversationPath("/c/abc/"), "abc");
  assert.equal(parseConversationPath("/"), null);
  assert.equal(parseConversationPath("/c"), null);
  assert.equal(parseConversationPath("/c/"), null);
  assert.equal(parseConversationPath("/c/a/b"), null);
  assert.equal(parseConversationPath("/workspace/c/abc"), null);
});

test("parseConversationPath decodes encoded ids", () => {
  assert.equal(parseConversationPath("/c/a%2Fb"), "a/b");
});

test("buildConversationPath is the inverse of parseConversationPath", () => {
  for (const id of ["abc", "a/b", "中文"]) {
    assert.equal(parseConversationPath(buildConversationPath(id)), id);
  }
  assert.equal(buildConversationPath(null), "/");
});
