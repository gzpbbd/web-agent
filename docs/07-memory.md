# 07 记忆系统

## 1. 记忆分类

| kind | 含义 | 示例 | 写入来源 |
|---|---|---|---|
| `episodic` | 情景记忆,会话中的事件与结论 | "用户上次要求对比伊利与蒙牛" | run 结束后提取 |
| `semantic` | 语义记忆,事实/知识 | "伊利 600887 为上交所主板" | 显式提取 |
| `preference` | 偏好记忆,用户偏好与规则 | "用户倾向看五年财务数据" | 显式提取/交互推断 |
| `profile` | 画像,蒸馏产物 | 用户 + agent 维度的长期总结 | 定期蒸馏任务 |

**短期记忆** = 会话消息窗口(见 [06-context.md](06-context.md));
**长期记忆** = `memory_entries` 表(pgvector)。

## 2. 写入流水线(异步)

```text
run_completed
  → 入 background 队列(记忆提取任务)
  → LLM 提取:从对话中抽 {kind, content, importance}
  → 嵌入(embedding model)
  → 去重:余弦相似度 ≥ 0.9 → 合并更新(importance 取高)
  → 写入 memory_entries
  → 事件 memory_written
```

提取提示词(草案):

```text
从以下对话中提取值得长期记住的信息:
- 用户明确表达的偏好或规则(preference)
- 稳定的事实与结论(semantic)
- 重要的情景事件(episodic)
输出 JSON 数组,每项含 kind/content/importance(0-1)。
```

## 3. 检索流水线

```text
组装上下文时
  → 查询构造:最近用户消息 + 当前任务摘要
  → 嵌入
  → pgvector 检索 top-k(过滤 user_id, agent_id, 可选 kind)
  → 重排:相似度 + 新鲜度(时间衰减) + importance
  → 格式化注入上下文(memory 区块,带编号)
  → 更新 last_accessed_at
```

检索结果注入示例:

```text
[长期记忆]
1. 用户偏好:倾向看五年财务数据(importance 0.8, 3 天前)
2. 事实:伊利股份 600887,上交所主板(importance 0.9)
...
```

## 4. 蒸馏与整理(定期)

- 每日/每周任务,按 `user_id + agent_id` 分组:
  1. 读取近期高 importance 条目;
  2. LLM 生成/更新 `profile` 画像摘要;
  3. 低 importance 且长时间未访问的条目降权或清理;
  4. 合并重复条目。
- 蒸馏结果仍存 `memory_entries`,检索时 `profile` 优先注入。

## 5. 接口设计

```python
class MemoryStore(Protocol):
    async def add(self, entry: MemoryEntry) -> str: ...
    async def query(
        self,
        embedding: Vector,
        user_id: str,
        agent_id: str | None,
        kinds: list[str] | None,
        top_k: int,
    ) -> list[ScoredEntry]: ...
    async def merge(self, entry_id: str, content: str, importance: float) -> None: ...
    async def delete(self, entry_id: str) -> None: ...


class MemoryService:
    async def extract_and_store(self, run_id: str) -> None:
        """后台 worker 调用:提取→嵌入→去重→落库"""

    async def retrieve(self, session: SessionState, query: str) -> list[MemoryEntry]:
        """上下文组装时调用"""

    async def consolidate(self, user_id: str, agent_id: str) -> None:
        """定期蒸馏"""
```

## 6. 与上下文系统的关系

- 记忆检索是上下文组装中间件的一部分(memory 区块);
- 会话窗口负责"最近的、逐字的"信息,记忆负责"久远的、语义的"信息;
- 模型也可以主动调用 `memory_search` 工具做按需检索(受权限约束)。

## 7. 记忆评测思路(配合 09-eval.md)

- **命中率**:构造需要记忆的场景,验证模型是否能利用到(黄金用例);
- **去重率**:同一事实反复出现时,条目数不膨胀;
- **一致性**:蒸馏后的 profile 与原始记录不矛盾;
- **遗忘曲线**:低价值条目是否按预期降权。

## 8. 开放问题

- 多 agent 间记忆是否共享(默认不共享,按 agent_id 隔离)。
- 用户能否手动管理记忆(查看/删除)——预计 v2 提供接口。
- 记忆写入是否需要用户确认(涉及隐私,预留审批位)。
