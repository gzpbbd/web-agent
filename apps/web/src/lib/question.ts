import type { UserQuestionAnswer, UserQuestionItem } from "@web-agent/contracts";

/** 单个问题的草稿：选了哪些 label、自由输入写了什么。 */
export interface QuestionDraft {
  selected: string[];
  custom: string;
}

export type QuestionDrafts = Record<string, QuestionDraft>;

/** 每题一个空草稿（提问出现或切换时重置）。 */
export function emptyDrafts(questions: UserQuestionItem[]): QuestionDrafts {
  const drafts: QuestionDrafts = {};
  for (const question of questions) drafts[question.id] = { selected: [], custom: "" };
  return drafts;
}

/** 点选项：单选替换 / 再点取消；多选切换。 */
export function toggleOption(question: UserQuestionItem, draft: QuestionDraft, label: string): void {
  const picked = draft.selected.includes(label);
  if (question.multiSelect) {
    draft.selected = picked ? draft.selected.filter((item) => item !== label) : [...draft.selected, label];
    return;
  }
  draft.selected = picked ? [] : [label];
}

/** 把草稿收成提交给服务端的答案：只带真正回答了的题目，自由输入去空白。 */
export function collectAnswers(questions: UserQuestionItem[], drafts: QuestionDrafts): UserQuestionAnswer[] {
  const answers: UserQuestionAnswer[] = [];
  for (const question of questions) {
    const draft = drafts[question.id];
    if (!draft) continue;
    const custom = draft.custom.trim();
    if (draft.selected.length === 0 && !custom) continue;
    answers.push({
      id: question.id,
      selected: [...draft.selected],
      ...(custom ? { custom } : {}),
    });
  }
  return answers;
}

/** 是否至少有一题被回答（决定“提交回答”是否可用）。 */
export function hasAnswer(questions: UserQuestionItem[], drafts: QuestionDrafts): boolean {
  return collectAnswers(questions, drafts).length > 0;
}
