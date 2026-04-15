# Claude Code 核心架构设计

## 一、核心设计概览

### 1.1 核心机制
- **单线程主 Agent 循环**：`QueryEngine.ts` 中的 LLM 调用与 tool-call 循环。
- **规划系统**：基于 `EnterPlanModeTool` 和 `ExitPlanModeTool` 的 Plan 模式。
- **记忆系统**：`memdir/` 持久化记忆与 `extractMemories/` 自动提取。
- **Agentic 智能体机制**：`AgentTool` 子 Agent、`coordinator/` 多 Agent 编排以及 `TeamCreateTool`。
- **安全可观测**：Permission 权限系统与 OpenTelemetry 遥测。

### 1.2 其他关键模块
- **Tool System**：约 40 个自包含的工具模块，定义了 schema、权限和执行逻辑。
- **Command System**：约 50 个 `/` 命令的用户界面层。
- **Bridge 系统**：IDE 扩展（VS Code/JetBrains）的双向通信层（**最独特的设计之一**）。
- **MCP 集成**：Model Context Protocol 服务器连接管理（**最独特的设计之一**）。
- **Context 压缩**：`compact/` 对话上下文压缩与 token 管理。
- **Skill 系统**：`skills/` 可复用工作流，支持用户自定义。
- **Plugin 架构**：内置与第三方插件加载。
- **Feature Flags**：Bun 编译时死码消除，支持 PROACTIVE、VOICE_MODE 等特性。
- **React/Ink UI**：终端 UI 组件系统（约 140 个组件）。
- **LSP 集成**：Language Server Protocol 支持。
- **Git 工作流**：Worktree 隔离、自动 commit 等。

---

## 二、单线程主 Agent 循环架构分析

### 2.1 整体架构：三层嵌套的 AsyncGenerator
整个 Agent 循环由三层协程嵌套组成，利用 JavaScript 的 `yield*` 委托机制实现事件流的透传：
1. **第1层**：`QueryEngine.submitMessage()`（会话生命周期管理）
2. **第2层**：`yield* query(queryParams)`（循环包装器，命令生命周期通知）
3. **第3层**：`yield* queryLoop(params)`（真正的 `while(true)` 主循环）
4. **第4层**：`for await (callModel())`（SSE 流式 API 调用）

> **关键设计**：这不是递归调用，而是 `while(true)` 无限循环配合 `state` 对象在轮次间传递。

### 2.2 核心循环结构（queryLoop 的单次迭代阶段）
一次完整的迭代（按 `queryCheckpoint` 标记）包含以下 10 个步骤：
1. **进入循环**：`query_fn_entry`
2. **历史裁剪**：`query_snip_start/end`（上下文压缩第1层）
3. **微压缩**：`query_microcompact_*`（上下文压缩第2层）
4. **自动全量压缩**：`query_autocompact_*`（上下文压缩第3层）
5. **初始化**：`query_setup_*`（初始化 StreamingToolExecutor 等）
6. **API 调用与流式接收**：`query_api_loop_start/end`
   - 执行 `for await (callModel())` 进行 LLM 推理。
   - 判断 `needsFollowUp`（是否需要后续工具调用）。
   - **终止分支**：如果 `needsFollowUp == false`，处理错误恢复、stop hooks 或 token budget 后 `return` 终止。
7. **工具执行**：`query_tool_execution_start/end`
   - 执行 `runTools()` 或 `streamingToolExecutor.getRemainingResults()`。
   - 这是循环最后一个实质阶段，包含 AgentTool 子 Agent 的执行。
8. **收集附件**：收集 attachments（内存/技能/队列命令注入）。
9. **轮次检查**：进行 `maxTurns` 检查。
10. **进入下一轮**：`query_recursive_call`
    - 更新状态：`state = { messages: [...旧, ...assistant, ...toolResults] }`
    - 执行 `continue` 回到步骤 1。

### 2.3 单线程的具体含义
- **串行的轮次迭代**：API 调用 → 工具执行 → 下一轮调用，完全串行，无并行 API 请求。
- **单线程事件循环**：利用 `async/await` + `AsyncGenerator` 实现协作式并发，I/O 不阻塞，但同一时刻只有一个活动任务。
- **流式处理的伪并发**：`StreamingToolExecutor` 可在接收响应时并行执行已完成的工具调用，但仍在同一事件循环中。

### 2.4 QueryEngine 的职责边界
`QueryEngine`（第1层）不参与推理循环，主要负责：
- **会话状态持久化**：`recordTranscript()`, `flushSessionStorage()`
- **SDK 消息格式转换**：`normalizeMessage()`, `buildSystemInitMessage()`
- **用量/成本追踪**：`accumulateUsage()`, `getTotalCost()`
- **预算限制**：`maxBudgetUsd`, `maxTurns`
- **权限拒绝记录**：`permissionDenials`
- **压缩历史管理**：snip replay
- **终止结果封装**：yield `{ type: 'result', ... }`

---

## 三、Prompt 处理机制

### 3.1 Prompt 处理的 9 个阶段
| 阶段 | 任务 | 关键文件 |
|---|---|---|
| 1. 输入预处理 | 图片压缩、格式归一化 | `processUserInput.ts` |
| 2. 路由判断 | 斜杠命令 vs 普通 prompt vs ultraplan | `processUserInput.ts` |
| 3. Attachment 解析 | @文件读取、MCP资源、IDE选中 | `attachments.ts` |
| 4. Hooks 执行 | 用户自定义 shell hook 拦截/注入 | `hooks.ts` |
| 5. 消息构建 | 打包成 `UserMessage[]` | `processTextPrompt.ts` |
| 6. Context 组装 | system / userContext / systemContext 三路合并 | `QueryEngine.ts` |
| 7. 上下文压缩 | 4 道防线把历史压缩到 context window 以内 | `query.ts` |
| 8. API 请求构建 | 打 cache_control 标记、序列化工具 Schema | `claude.ts` |
| 9. 发给模型 | HTTP streaming 请求 | `claude.ts` |

### 3.2 详细处理流程解析
1. **阶段一：输入预处理**
   - **图片处理**：压缩/降采样到 API 限制内，生成 metadata。
   - **模式判断**：检测 "ultraplan" 关键词路由。
   - **命令分叉**：以 `/` 开头执行本地命令或注入 SKILL，否则作为普通文本。
   - **Attachment 解析**：并行扫描 `@` 提及（文件、MCP、Agent）、IDE 选中代码及技能搜索。
   - **Hooks 执行**：执行用户配置的 shell hooks，可拦截或附加输出。
2. **阶段二：消息构建**
   - 将用户原始输入、文件内容、图片元数据等打包推入 `mutableMessages` 数组。
3. **阶段三：Context 组装**
   - 合并完整对话历史、System Prompt（行为指引）、User Context（CLAUDE.md 等）和 System Context（Git 状态）。
4. **阶段四：上下文压缩（详见第四部分）**
   - 依次经过：跳过旧历史 → 工具结果截断 → 历史裁剪(snip) → 微压缩(microcompact) → 上下文折叠(contextCollapse) → 全量压缩(autocompact)。
5. **阶段五：API 请求构建**
   - 对 System Prompt 分块并打 `cache_control` 标记。
   - 在对话历史的倒数第一条消息上打缓存断点。
   - 序列化所有可用工具的 JSON Schema。

### 3.3 发送给 API 的数据结构示例
```json
{
  "model": "claude-opus-4-6",
  "system": [
    {
      "type": "text",
      "text": "x-anthropic-billing-header: ..."
    },
    {
      "type": "text", 
      "text": "You are an interactive agent... # System ...",
      "cache_control": { "type": "ephemeral", "scope": "global" }
    },
    {
      "type": "text",
      "text": "# Environment\nCWD: /xxx\ngitStatus: ...\nCLAUDE.md: ...",
      "cache_control": { "type": "ephemeral" }
    }
  ],
  "messages": [
    { "role": "user", "content": "历史消息1..." },
    { "role": "assistant", "content": "历史回复1..." },
    {
      "role": "user",
      "content": [
        {
          "type": "text",
          "text": "历史消息N-1...",
          "cache_control": { "type": "ephemeral" }
        }
      ]
    },
    { "role": "user", "content": "这次用户的新输入..." }
  ]
}
```

---

## 四、上下文压缩机制全览 (queryLoop 内部)

每轮 `queryLoop` 在调用 LLM 之前，会依次经过四道压缩关卡。每道关卡都会检查是否需要处理，不需要则直接放行。

### 4.1 snip（历史裁剪）
- **操作对象**：消息历史数组中间的某段消息。
- **机制**：找到一个"写操作旋转点"，把之前积累的大量工具调用轮次从数组中间整块删掉，保留头部早期上下文和尾部最新对话。
- **持久化**：磁盘上的 `.jsonl` 文件保留完整记录，仅在 boundary 消息中记录 `removedUuids`，恢复时可避免 token 爆炸。

### 4.2 microcompact（微压缩）
- **操作对象**：工具调用的返回值（如 Read, Bash, Grep 等）。
- **机制**：保留最近 N 条，清除其余旧条目的内容。
- **双路径策略**：
  1. **Cached Microcompact**：不修改本地消息，将删除指令附在 API 请求的 `cache_edits` 中，**完全不破坏 prompt cache**。
  2. **Time-based Microcompact**：若对话间隔超 60 分钟（缓存已过期），直接将旧结果替换为占位符字符串。

### 4.3 contextCollapse（上下文折叠）
- **操作对象**：旧轮次对话。
- **机制**：**非破坏性**压缩。当 token 超过限制 90% 时，标记某段历史为"待折叠"，异步启动子 Agent 生成摘要。
- **视图投影**：下一轮开始时，将原始数组投影为 LLM 视图，用 `<collapsed>` 占位符替换已折叠段落。原始消息保留在磁盘，随时可逆。

### 4.4 autocompact（全量压缩）
- **操作对象**：整个会话历史。
- **机制**：**最后防线**。当 token 超过限制 93% 时触发（若开启 contextCollapse 则禁用）。启动一次完整的 LLM 调用生成整段对话的详细摘要。
- **替换逻辑**：用摘要替换内存中的消息数组，并重新注入压缩前读过的文件内容以快速重建缓存。原始消息永久保留在磁盘的 `.jsonl` 中。