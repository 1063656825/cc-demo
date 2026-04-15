# Claude Code Plan 模式深度分析

## 一、Plan 模式是什么

Plan 模式是 CC 的**"先规划、再执行"**机制，核心目的是：在动手写代码前，让 Agent 先探索代码库、理解需求、设计方案，并通过人工审批，防止方向跑偏导致大量返工。

---

## 二、整体流程图

```
用户发出任务
     │
     ▼
[模型判断是否需要规划]
     │  满足触发条件？（架构决策 / 多文件改动 / 需求不清等）
     ▼
EnterPlanMode Tool 调用
     │  shouldDefer: true → 先向用户请求批准
     ▼
[用户批准进入 Plan Mode]
     │
     ▼
系统注入 plan_mode attachment（通过 messages.ts）
     │  在 tool_result 里附加"只读探索 + 写 plan 文件"的详细指令
     ▼
[Plan 阶段执行（两种工作流）]
     │
     ├──── 5-Phase Workflow（外部用户默认）
     │         Phase 1: 并行启动 Explore Agents 探索代码库
     │         Phase 2: 启动 Plan Agents 设计实现方案
     │         Phase 3: Review，使用 AskUserQuestion 澄清疑点
     │         Phase 4: 写最终 plan 文件（唯一可写的文件）
     │         Phase 5: 调用 ExitPlanMode
     │
     └──── Interview Workflow（内部/实验性）
               迭代循环：Explore → 写 plan 片段 → AskUserQuestion
               直到 plan 完整后调用 ExitPlanMode
     │
     ▼
ExitPlanMode Tool 调用
     │  shouldDefer: true → 向用户展示 plan 内容请求批准
     │  用户可在 UI 中直接编辑 plan
     ▼
[用户批准 Plan]
     │
     ▼
退出 Plan Mode → 恢复之前的权限模式
模型开始执行实现（附带 plan 内容的 tool_result 作为上下文）
```

---

## 三、关键实现拆解

### 3.1 Plan Mode 触发机制

**工具层面**：`EnterPlanModeTool`（`src/tools/EnterPlanModeTool/EnterPlanModeTool.ts`）

- `shouldDefer: true`：工具执行前必须获得用户批准
- `isReadOnly: true`：进入 plan mode 本身是只读操作
- `isEnabled()`：在 channels 模式下（Telegram/Discord）自动禁用，因为无法弹出审批 UI

**触发时机判断**（来自 `prompt.ts` 的 tool prompt）：
> 这里使用上区分了使用的用户，外部用户更倾向引导规划，内部用户更激进执行能自己执行就自己执行。这里的判断都是 大模型自己判断的。

外部用户版（激进策略）：
- 新功能实现
- 多种合理方案都存在
- 影响现有行为的代码改动
- 架构决策
- 涉及 2-3 个以上文件
- 需求不清晰
- 如果你会用 AskUserQuestion 问方案，就改用 EnterPlanMode

内部版（Ant 版，保守策略）：
- 只在真正存在歧义时才用
- 如果实现路径清晰就直接动手

> **值得学习**：根据用户类型（内部 vs 外部）给 LLM 不同的触发策略，外部用户更倾向引导规划（防止错误），内部用户更激进执行（减少摩擦）。

---

### 3.2 Plan Mode 状态管理

**权限模式切换**（`src/utils/permissions/permissionSetup.ts`）：

```
进入 Plan Mode：
  当前 mode → 保存到 prePlanMode
  切换 mode = 'plan'
  若当前是 auto mode → 根据配置决定是否继续用 auto 语义

退出 Plan Mode：
  mode = prePlanMode（恢复之前的模式）
  若 auto mode gate 被熔断 → fallback 到 'default' 而非 auto
```

**Plan Mode 是一个独立的权限层**：在 plan mode 期间，模型只能操作 plan 文件，其他所有写操作都被拦截。

---

### 3.3 Plan 文件管理

**存储路径**（`src/utils/plans.ts`）：

- 默认路径：`~/.claude/plans/{word-slug}.md`
- 可通过 `settings.plansDirectory` 配置
- 文件名使用**单词组合 slug**（非 UUID，人类可读），例如 `brave-tiger.md`
- Sub-agents 有独立 plan 文件：`{slug}-agent-{agentId}.md`

**Plan 文件恢复机制**（Remote/CCR 环境）：

当 session resume 时，若 plan 文件丢失（Remote 环境文件不持久化），按优先级恢复：
1. 从 transcript 中的 `file_snapshot` 系统消息恢复（plan 文件内容在每次更新时快照到 transcript）
2. 从 message history 中搜索：
   - `ExitPlanMode` tool_use input 里的 plan 字段
   - UserMessage 的 `planContent` 字段
   - `plan_file_reference` attachment

> **值得学习**：Plan 文件通过三重恢复机制保证 Remote 环境下的持久性，而本地环境直接读文件系统。这是云端 Agent 状态持久化的经典模式。

---

### 3.4 Plan 指令注入机制

**注入时机**：在 `EnterPlanMode` tool 的 `mapToolResultToToolResultBlockParam` 中，通过 tool_result content 注入详细工作流指令。

**两阶段注入**：

1. **首次进入**：注入完整指令（full instructions via `messages.ts` `getPlanModeV2Instructions`）
2. **后续 turns（compact/clear 后）**：注入 sparse reminder（简化版，提醒模型仍在 plan mode）

```typescript
// compact 后重新注入 plan mode attachment
createPlanModeAttachmentIfNeeded(context) // src/services/compact/compact.ts
```

---

### 3.5 5-Phase Workflow 详解

```
Phase 1: Initial Understanding
  → 并行启动最多 3 个 explore agents（订阅级别决定数量）
  → 搜索现有函数、工具、模式，避免重复造轮子

Phase 2: Design
  → 启动 plan agents 设计方案
  → 企业/团队用户可并行多个视角（简洁 vs 性能 vs 可维护性）

Phase 3: Review
  → 阅读关键文件，验证方案对齐用户意图
  → 用 AskUserQuestion 解决残余疑问

Phase 4: Final Plan（受实验控制，4个变体）
  - control: 完整计划，含 Context、文件路径、函数引用、验证方法
  - trim:    简化版，Context 单行，验证只写单命令
  - cut:     精简版，不写 Context，每文件一行，禁止废话
  - cap:     最严格，硬限制 40 行，省略即删 prose

Phase 5: Call ExitPlanMode
  → 必须以 AskUserQuestion 或 ExitPlanMode 结束 turn
  → 绝不能用普通文本问"这个方案可以吗"
```

> **值得学习**：Phase 4 有 A/B 实验（`tengu_pewter_ledger`），通过 GrowthBook feature flag 控制 plan 文件长度，实验目标是降低 cost（plan 越长，后续执行 token 越多），同时保持实现质量。这是在 Prompt 层面做实验的典范。

---

### 3.6 Interview Workflow（更自然的交互模式）

区别于 5-Phase 的批量探索，Interview Workflow 是**增量循环**：

```
Loop:
  1. Explore（读几个关键文件）
  2. 立即更新 plan 文件（不要等到最后）
  3. AskUserQuestion（有歧义就问，不要猜）
  4. 回到 1

直到 plan 完整 → 调用 ExitPlanMode
```

**提问原则**：
- 不问能从代码里找到答案的问题
- 批量提问（一次 AskUserQuestion 问多个）
- 只问用户才能回答的：需求偏好、权衡取舍、边界情况优先级

---

### 3.7 退出时的 Plan 批准流程

**ExitPlanModeV2Tool**（`src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.ts`）：

1. 从磁盘读取 plan 文件内容（不通过 input 传入，防止绕过文件写入步骤）
2. 展示给用户审批
3. 用户可在 UI 中**直接编辑** plan（`planWasEdited` 标记）
4. 批准后，plan 内容附加在 tool_result 里（`## Approved Plan:`），让模型进入实现阶段时能引用

**Team/Multi-Agent 场景**：
- Teammate agent 调用 `ExitPlanMode` 时，若 `isPlanModeRequired()`，plan 会通过 mailbox 发给 Team Leader 审批
- Leader 审批后，agent 才能继续执行

---

## 四、值得学习的设计亮点

### 1. Tool 即状态机转换

Plan mode 的进出通过两个 Tool 实现，`EnterPlanMode` 和 `ExitPlanMode` 本质上是**状态机转换操作**，且都通过 `shouldDefer: true` 强制人工确认。整个模式转换链路：

```
normal → (EnterPlanMode, 用户批准) → plan → (ExitPlanMode, 用户批准) → normal
```

### 2. Tool Result 作为指令注入通道

不是通过修改系统 prompt，而是通过 **tool_result content** 注入工作流指令。这样：
- 指令紧跟在触发动作后面，上下文关联性强
- 不污染全局 system prompt
- 可以根据当时状态动态生成（是否 sub-agent、是否已存在 plan 文件等）

### 3. Plan 文件作为"持久化工作记忆"

Plan 文件不只是给用户看的，它是 Agent 在整个 plan 阶段的**可持久化工作记忆**：
- 模型边探索边写，增量更新
- 跨 compact/context clear 后仍可读取
- Resume 时有三重恢复机制
- 实现阶段通过 tool_result 传入，作为执行上下文

### 4. 禁止"问批准"的设计

通过 prompt 明确禁止模型用文字或 AskUserQuestion 问"这个方案可以吗"——只能用 `ExitPlanMode`。这避免了 UX 混乱：用户只有一个明确的审批动作。

### 5. 订阅等级影响 Agent 并行度

```typescript
// Pro Max 20x + enterprise/team: 3 agents
// 其他: 1 agent
getPlanModeV2AgentCount()
```

高付费用户在 Plan 阶段可以并行更多探索/设计 agents，提升规划质量。这是产品差异化的一个很聪明的切入点。

### 6. Plan 文件长度的实验性控制

对 plan 文件长度做 A/B 实验，核心洞察：
- plan 越长 → 实现阶段消耗 token 越多 → cost 越高
- 但 plan 太短 → 信息不足 → 实现质量下降 → 用户反馈变差

通过实验找最优平衡点，而不是凭感觉规定格式。

---

## 五、设计总结

CC 的 Plan 模式本质上是**在 Agent 执行循环中插入的"人类检查点"**：

| 阶段 | 约束 | 目标 |
|------|------|------|
| 进入 plan mode | 用户批准 | 防止自动进入无人监督的规划 |
| plan 阶段 | 只读 + 只能写 plan 文件 | 安全探索，不产生副作用 |
| 退出 plan mode | 用户审批 + 可编辑 | 对齐方案，防止方向跑偏 |
| 实现阶段 | plan 内容作为上下文 | 确保实现符合已批准的方案 |

这套机制解决了 AI Agent 的核心焦虑：**"它会不会乱做？"** —— 通过强制的规划→审批→执行流程，将用户控制权编码进了 Agent 的行为模式里。
