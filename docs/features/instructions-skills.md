# 项目指令与技能（AGENTS.md / SKILL.md）

相关：[[design-decisions.md|设计取舍]] · [[features/tools.md|工具体系]] · [[features/mcp.md|MCP]] · [[features/schedules.md|定时任务]]

## 目标

让 web-agent 直接复用用户在 **Codex / dsh / Claude Code** 里已经维护好的两类“静态上下文”：

- **项目指令**（`AGENTS.md` / `CLAUDE.md`）：仓库约定、编码规范、构建与测试命令、注意事项；
- **技能**（`SKILL.md`）：按需加载的操作手册（某个框架怎么用、某类任务怎么做），模型先看目录、用到时再读全文。

## 关键决定：不设 web-agent 专属目录

最初的一版把配置放在项目里的 `.web-agent/`。这会让同一个仓库为了几个 harness 各维护一份副本；
对“拿到一个已有项目就能直接干活”的 harness 来说这是反模式。所以 v7 **不引入 `.web-agent/`**，
而是扫描各 harness 已经在用的文件位置与格式：同一个仓库不需要任何 web-agent 专属文件。

## 参考实现

| harness | 项目指令 | 用户级指令 | 技能目录 |
| --- | --- | --- | --- |
| Codex | 从项目根到当前目录逐层找 `AGENTS.override.md` > `AGENTS.md`（可用 `project_doc_fallback_filenames` 增加别名） | `~/.codex/AGENTS.md` | `~/.codex/skills/<name>/SKILL.md` |
| Claude Code | `CLAUDE.md`（项目根 / 子目录）、`CLAUDE.local.md` | `~/.claude/CLAUDE.md` | `.claude/skills/`、`~/.claude/skills/` |
| dsh | `AGENTS.md`（及 `.local` 覆盖文件） | `~/.agents/` 共享目录 | `.agents/skills/`、`~/.agents/skills/` |

三者的共同点是：**按目录层级叠加、同一目录只取一份、项目级覆盖用户级**。web-agent 照这个模型实现，
并把三家的“别名”都认作同一个东西。

## 指令文件发现（`workspace-context.ts` · `loadInstructions`）

1. **用户级**：依次读 `~/.agents/AGENTS.md`、`~/.codex/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/.dsh/AGENTS.md`（存在才读）。
2. **项目级**：从工作区向上找到最近的 `.git` 作为项目根（没有 `.git` 就以工作区为根），
   再从项目根**逐层向下**走到工作区。每一层目录里：
   - 先按优先级取**第一个**存在的：`AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md`（同一目录只取一个，避免重复注入）；
   - 再额外叠加本地覆盖文件：`AGENTS.local.md`、`CLAUDE.local.md`。
3. **去重**：内容完全相同的文件只保留第一次出现的那份。
4. **预算**：所有指令文件合计最多 **24,000 字符**，超出部分截断并追加截断标记。

注入时每个文件带一个可读的 `label`：工作区内的文件用相对路径（如 `AGENTS.md`、`../../AGENTS.md`），
用户级文件用 `~/.agents/AGENTS.md` 这种形式，让模型知道约定来自哪一层。

## 技能发现（`discoverSkills`）

- **根目录顺序**（先项目、后用户，同名技能**先到先得**）：
  `<工作区>/.agents/skills` → `<工作区>/.claude/skills` → `<工作区>/.codex/skills` → `<工作区>/.dsh/skills`，
  然后是 `~/.agents/skills` → `~/.claude/skills` → `~/.codex/skills` → `~/.dsh/skills`。
- 每个技能是 `<root>/<目录>/SKILL.md`；名字取 frontmatter 的 `name`（缺省用目录名），
  描述取 frontmatter 的 `description`（缺省用正文第一条非标题行）。
- frontmatter 只解析 `name` / `description` 两个字段，支持 `|` / `>` 块标量（真实技能里常见）。
- 描述截断到 220 字符，目录最多列 60 个技能，避免把上下文预算吃光。

## 注入方式：目录进上下文，全文按需读

渐进式披露（progressive disclosure），和三家 harness 一致：

- **每次 run 的上下文消息**（`buildContextMessage`，不是 system prompt；保持 system prompt 前缀稳定以命中 provider 缓存）追加两段：
  - `## 项目指令（AGENTS.md / CLAUDE.md）`：每个文件的 `### <label>` + 全文；
  - `## 可用技能（skills）`：技能目录（名字 + 一句描述 + 来源）。
- **全文通过工具**：新增只读工具 `skill({ name })`（`infrastructure/tools/skill.ts`）：
  - 命中后返回该技能 `SKILL.md` 全文（最多 24,000 字符）、技能所在目录与来源，目录里的其它文件由模型用 `read_file` 读取；
  - 未命中返回 `SKILL_NOT_FOUND` 并列出可用技能名；
  - 属于只读工具（`READ_TOOLS`），无需设备、无需审批。

### 代码位置

| 文件 | 职责 |
| --- | --- |
| `apps/engine/src/application/workspace-context.ts` | `loadInstructions` / `discoverSkills` / `parseSkillFrontmatter` / `loadWorkspaceContext` |
| `apps/engine/src/domain/system-prompt.ts` | `ContextMessageInput` + `buildContextMessage` 的两段注入 |
| `apps/engine/src/infrastructure/tools/skill.ts` | `skill` 工具 |
| `apps/engine/src/application/run-worker.ts` | 每次 run 读取 `loadWorkspaceContext(thread.workspacePath)` 并传入上下文消息 |

## 边界与取舍

- 不解析 `@import` / 变量替换等语法，只做“读文件 + 注入”；不执行技能里的脚本，脚本仍走 `run_shell` 与权限审批。
- 不做每个技能的启用 / 禁用开关，也没有技能管理 UI（改文件即生效，下一次 run 重新扫描）。
- 扫描是每次 run 的实时文件系统读取（没有缓存），改完 `AGENTS.md` 立刻生效；目录不存在时直接跳过，开销可忽略。
- 超出 24k 字符的指令会被截断；用户级指令先于项目级进入预算。

## 验证

- `apps/engine/test/workspace-context.test.ts`（5 个用例）：层级叠加与优先级、`.local` 覆盖、用户级路径与去重、技能发现顺序与覆盖、frontmatter 解析。
- `scripts/smoke-v6.ts`：真实模型（GLM-5.4）在临时工作区里读到 `AGENTS.md` 的暗号并回复 `【V6-OK】`；
  上下文消息里出现 `项目指令（AGENTS.md` 与 `可用技能（skills）`；模型调用 `skill` 工具拿到 `SKILL-TOKEN-42`。

## 面试要点

- **为什么不用 `.web-agent/`**：配置格式的兼容性就是采用成本；复用已有 harness 的文件位置，用户迁移成本为 0。
- **为什么目录进上下文、全文用工具读**：所有技能全文都塞进上下文会挤占窗口且大部分用不到；目录很小，模型按需取全文。
- **为什么放在 context message 而不是 system prompt**：system prompt 保持稳定以复用 provider 的前缀缓存；指令 / 技能随工作区变化，放在每轮动态部分。
