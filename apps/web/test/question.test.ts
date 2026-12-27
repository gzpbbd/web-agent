import assert from "node:assert/strict";
import { test } from "node:test";
import type { UserQuestionItem } from "@web-agent/contracts";
import { collectAnswers, emptyDrafts, hasAnswer, toggleOption } from "../src/lib/question.ts";

const single: UserQuestionItem = { id: "q1", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] };
const multi: UserQuestionItem = {
  id: "q2",
  question: "要哪些？",
  multiSelect: true,
  options: [{ label: "X" }, { label: "Y" }],
};

test("single select: picking replaces the choice and picking again clears it", () => {
  const drafts = emptyDrafts([single]);
  const draft = drafts.q1!;
  toggleOption(single, draft, "A");
  assert.deepEqual(draft.selected, ["A"]);
  toggleOption(single, draft, "B");
  assert.deepEqual(draft.selected, ["B"]);
  toggleOption(single, draft, "B");
  assert.deepEqual(draft.selected, []);
});

test("multi select toggles labels on and off", () => {
  const drafts = emptyDrafts([multi]);
  const draft = drafts.q2!;
  toggleOption(multi, draft, "X");
  toggleOption(multi, draft, "Y");
  assert.deepEqual(draft.selected, ["X", "Y"]);
  toggleOption(multi, draft, "X");
  assert.deepEqual(draft.selected, ["Y"]);
});

test("collectAnswers keeps answered questions only and trims custom text", () => {
  const drafts = emptyDrafts([single, multi]);
  drafts.q1!.selected = ["A"];
  drafts.q1!.custom = "  省事  ";
  assert.deepEqual(collectAnswers([single, multi], drafts), [
    { id: "q1", selected: ["A"], custom: "省事" },
  ]);

  drafts.q2!.custom = "都要";
  assert.deepEqual(collectAnswers([single, multi], drafts), [
    { id: "q1", selected: ["A"], custom: "省事" },
    { id: "q2", selected: [], custom: "都要" },
  ]);
});

test("hasAnswer stays false until something is selected or typed", () => {
  const drafts = emptyDrafts([single, multi]);
  assert.equal(hasAnswer([single, multi], drafts), false);
  drafts.q2!.custom = "   ";
  assert.equal(hasAnswer([single, multi], drafts), false);
  drafts.q2!.custom = "补充";
  assert.equal(hasAnswer([single, multi], drafts), true);
});
