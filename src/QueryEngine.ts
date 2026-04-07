import { feature } from 'bun:bundle'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { randomUUID } from 'crypto'
import last from 'lodash-es/last.js'
import {
  getSessionId,
  isSessionPersistenceDisabled,
} from 'src/bootstrap/state.js'
import type {
  PermissionMode,
  SDKCompactBoundaryMessage,
  SDKMessage,
  SDKPermissionDenial,
  SDKStatus,
  SDKUserMessageReplay,
} from 'src/entrypoints/agentSdkTypes.js'
import { accumulateUsage, updateUsage } from 'src/services/api/claude.js'
import type { NonNullableUsage } from 'src/services/api/logging.js'
import { EMPTY_USAGE } from 'src/services/api/logging.js'
import stripAnsi from 'strip-ansi'
import type { Command } from './commands.js'
import { getSlashCommandToolSkills } from './commands.js'
import {
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
} from './constants/xml.js'
import {
  getModelUsage,
  getTotalAPIDuration,
  getTotalCost,
} from './cost-tracker.js'
import type { CanUseToolFn } from './hooks/useCanUseTool.js'
import { loadMemoryPrompt } from './memdir/memdir.js'
import { hasAutoMemPathOverride } from './memdir/paths.js'
import { query } from './query.js'
import { categorizeRetryableAPIError } from './services/api/errors.js'
import type { MCPServerConnection } from './services/mcp/types.js'
import type { AppState } from './state/AppState.js'
import { type Tools, type ToolUseContext, toolMatchesName } from './Tool.js'
import type { AgentDefinition } from './tools/AgentTool/loadAgentsDir.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from './tools/SyntheticOutputTool/SyntheticOutputTool.js'
import type { Message } from './types/message.js'
import type { OrphanedPermission } from './types/textInputTypes.js'
import { createAbortController } from './utils/abortController.js'
import type { AttributionState } from './utils/commitAttribution.js'
import { getGlobalConfig } from './utils/config.js'
import { getCwd } from './utils/cwd.js'
import { isBareMode, isEnvTruthy } from './utils/envUtils.js'
import { getFastModeState } from './utils/fastMode.js'
import {
  type FileHistoryState,
  fileHistoryEnabled,
  fileHistoryMakeSnapshot,
} from './utils/fileHistory.js'
import {
  cloneFileStateCache,
  type FileStateCache,
} from './utils/fileStateCache.js'
import { headlessProfilerCheckpoint } from './utils/headlessProfiler.js'
import { registerStructuredOutputEnforcement } from './utils/hooks/hookHelpers.js'
import { getInMemoryErrors } from './utils/log.js'
import { countToolCalls, SYNTHETIC_MESSAGES } from './utils/messages.js'
import {
  getMainLoopModel,
  parseUserSpecifiedModel,
} from './utils/model/model.js'
import { loadAllPluginsCacheOnly } from './utils/plugins/pluginLoader.js'
import {
  type ProcessUserInputContext,
  processUserInput,
} from './utils/processUserInput/processUserInput.js'
import { fetchSystemPromptParts } from './utils/queryContext.js'
import { setCwd } from './utils/Shell.js'
import {
  flushSessionStorage,
  recordTranscript,
} from './utils/sessionStorage.js'
import { asSystemPrompt } from './utils/systemPromptType.js'
import { resolveThemeSetting } from './utils/systemTheme.js'
import {
  shouldEnableThinkingByDefault,
  type ThinkingConfig,
} from './utils/thinking.js'

// Lazy: MessageSelector.tsx pulls React/ink; only needed for message filtering at query time
// 延迟加载：MessageSelector.tsx 会引入 React/ink；只在查询时进行消息过滤才需要
/* eslint-disable @typescript-eslint/no-require-imports */
const messageSelector =
  (): typeof import('src/components/MessageSelector.js') =>
    require('src/components/MessageSelector.js')

import {
  localCommandOutputToSDKAssistantMessage,
  toSDKCompactMetadata,
} from './utils/messages/mappers.js'
import {
  buildSystemInitMessage,
  sdkCompatToolName,
} from './utils/messages/systemInit.js'
import {
  getScratchpadDir,
  isScratchpadEnabled,
} from './utils/permissions/filesystem.js'
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  handleOrphanedPermission,
  isResultSuccessful,
  normalizeMessage,
} from './utils/queryHelpers.js'

// Dead code elimination: conditional import for coordinator mode
// 死代码消除：coordinator 模式的条件导入
/* eslint-disable @typescript-eslint/no-require-imports */
const getCoordinatorUserContext: (
  mcpClients: ReadonlyArray<{ name: string }>,
  scratchpadDir?: string,
) => { [k: string]: string } = feature('COORDINATOR_MODE')
  ? require('./coordinator/coordinatorMode.js').getCoordinatorUserContext
  : () => ({})
/* eslint-enable @typescript-eslint/no-require-imports */

// Dead code elimination: conditional import for snip compaction
// 死代码消除：snip 压缩的条件导入
/* eslint-disable @typescript-eslint/no-require-imports */
const snipModule = feature('HISTORY_SNIP')
  ? (require('./services/compact/snipCompact.js') as typeof import('./services/compact/snipCompact.js'))
  : null
const snipProjection = feature('HISTORY_SNIP')
  ? (require('./services/compact/snipProjection.js') as typeof import('./services/compact/snipProjection.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

export type QueryEngineConfig = {
  cwd: string
  tools: Tools
  commands: Command[]
  mcpClients: MCPServerConnection[]
  agents: AgentDefinition[]
  canUseTool: CanUseToolFn
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  initialMessages?: Message[]
  readFileCache: FileStateCache
  customSystemPrompt?: string
  appendSystemPrompt?: string
  userSpecifiedModel?: string
  fallbackModel?: string
  thinkingConfig?: ThinkingConfig
  maxTurns?: number
  maxBudgetUsd?: number
  taskBudget?: { total: number }
  jsonSchema?: Record<string, unknown>
  verbose?: boolean
  replayUserMessages?: boolean
  /** Handler for URL elicitation triggered by MCP tool -32042 errors. 由 MCP 工具 -32042 错误触发的 URL 询问处理器。 */
  handleElicitation?: ToolUseContext['handleElicitation']
  includePartialMessages?: boolean
  setSDKStatus?: (status: SDKStatus) => void
  abortController?: AbortController
  orphanedPermission?: OrphanedPermission
  /**
   * Snip boundary handler: receives each yielded system message and the current mutableMessages store.
   * Returns undefined if the message is not a snip boundary; otherwise returns the snip replay result.
   * Injected by ask() when HISTORY_SNIP is enabled, so feature-gated strings stay within the gated module
   * (keeping QueryEngine free of excluded strings, even if feature() returns false under bun test).
   * SDK-only: REPL keeps full history for UI scrollback and projects via projectSnippedView on demand;
   * QueryEngine truncates here to bound memory for long-running headless sessions (no UI to retain).
   * Snip 边界处理器：接收每个 yielded 系统消息以及当前的 mutableMessages 存储。
   * 如果消息不是 snip 边界则返回 undefined；否则返回重放的 snip 结果。
   * 由 ask() 在启用 HISTORY_SNIP 时注入，这样功能门控的字符串就保留在门控模块内
   *（使 QueryEngine 不包含被排除的字符串，即使 feature() 在 bun test 下返回 false 也可测试）。
   * 仅 SDK 使用：REPL 保留完整历史以支持 UI 滚动回溯，并通过 projectSnippedView 按需投影；
   * QueryEngine 在此处截断以限制长时间无头会话的内存（无 UI 需保留）。
   */
  snipReplay?: (
    yieldedSystemMsg: Message,
    store: Message[],
  ) => { messages: Message[]; executed: boolean } | undefined
}

/**
 * QueryEngine owns the query lifecycle and session state for a conversation.
 * It extracts the core logic of ask() into a standalone class, usable by headless/SDK paths
 * and (in future phases) REPL.
 *
 * One QueryEngine per conversation. Each submitMessage() call starts a new turn in the same conversation.
 * State (messages, file cache, usage, etc.) persists across turns.
 *
 * QueryEngine 拥有对话的查询生命周期和会话状态。
 * 它将 ask() 的核心逻辑提取到一个独立的类中，可供无头/SDK 路径以及（未来阶段）REPL 使用。
 *
 * 每个对话一个 QueryEngine。每次 submitMessage() 调用都会在同一对话中开始一个新的轮次。
 * 状态（消息、文件缓存、用量等）在轮次之间持久保存。
 */
export class QueryEngine {
  private config: QueryEngineConfig
  private mutableMessages: Message[]
  private abortController: AbortController
  private permissionDenials: SDKPermissionDenial[]
  private totalUsage: NonNullableUsage
  private hasHandledOrphanedPermission = false
  private readFileState: FileStateCache
  // Turn-scoped skill discovery tracking (for was_discovered field in tengu_skill_tool_invocation).
  // Must persist across processUserInputContext rebuilds inside submitMessage,
  // but cleared at the start of each submitMessage to avoid unbounded growth across turns in SDK mode.
  // 轮次作用域的技能发现追踪（用于 tengu_skill_tool_invocation 的 was_discovered 字段）。
  // 必须在 submitMessage 内部的两次 processUserInputContext 重建之间持久保存，
  // 但在每次 submitMessage 开始时清空，以避免 SDK 模式下多个轮次的无限增长。
  private discoveredSkillNames = new Set<string>()
  private loadedNestedMemoryPaths = new Set<string>()

  constructor(config: QueryEngineConfig) {
    this.config = config
    this.mutableMessages = config.initialMessages ?? []
    this.abortController = config.abortController ?? createAbortController()
    this.permissionDenials = []
    this.readFileState = config.readFileCache
    this.totalUsage = EMPTY_USAGE
  }

  async *submitMessage(
    prompt: string | ContentBlockParam[],
    options?: { uuid?: string; isMeta?: boolean },
  ): AsyncGenerator<SDKMessage, void, unknown> {
    const {
      cwd,
      commands,
      tools,
      mcpClients,
      verbose = false,
      thinkingConfig,
      maxTurns,
      maxBudgetUsd,
      taskBudget,
      canUseTool,
      customSystemPrompt,
      appendSystemPrompt,
      userSpecifiedModel,
      fallbackModel,
      jsonSchema,
      getAppState,
      setAppState,
      replayUserMessages = false,
      includePartialMessages = false,
      agents = [],
      setSDKStatus,
      orphanedPermission,
    } = this.config

    this.discoveredSkillNames.clear()
    setCwd(cwd)
    const persistSession = !isSessionPersistenceDisabled()
    const startTime = Date.now()

    // Wrap canUseTool to track permission denials.
    // 包装 canUseTool 以追踪权限拒绝
    const wrappedCanUseTool: CanUseToolFn = async (
      tool,
      input,
      toolUseContext,
      assistantMessage,
      toolUseID,
      forceDecision,
    ) => {
      const result = await canUseTool(
        tool,
        input,
        toolUseContext,
        assistantMessage,
        toolUseID,
        forceDecision,
      )

        // Track denials for SDK reporting.
        // 追踪拒绝记录以供 SDK 上报
      if (result.behavior !== 'allow') {
        this.permissionDenials.push({
          tool_name: sdkCompatToolName(tool.name),
          tool_use_id: toolUseID,
          tool_input: input,
        })
      }

      return result
    }

    const initialAppState = getAppState()
    const initialMainLoopModel = userSpecifiedModel
      ? parseUserSpecifiedModel(userSpecifiedModel)
      : getMainLoopModel()

    const initialThinkingConfig: ThinkingConfig = thinkingConfig
      ? thinkingConfig
      : shouldEnableThinkingByDefault() !== false
        ? { type: 'adaptive' }
        : { type: 'disabled' }

    headlessProfilerCheckpoint('before_getSystemPrompt')
    // Narrow once so TS tracks the type in the conditional branches below.
    // 收窄一次，让 TS 在下面的条件分支中追踪类型。
    const customPrompt =
      typeof customSystemPrompt === 'string' ? customSystemPrompt : undefined
    const {
      defaultSystemPrompt,
      userContext: baseUserContext,
      systemContext,
    } = await fetchSystemPromptParts({
      tools,
      mainLoopModel: initialMainLoopModel,
      additionalWorkingDirectories: Array.from(
        initialAppState.toolPermissionContext.additionalWorkingDirectories.keys(),
      ),
      mcpClients,
      customSystemPrompt: customPrompt,
    })
    headlessProfilerCheckpoint('after_getSystemPrompt')
    const userContext = {
      ...baseUserContext,
      ...getCoordinatorUserContext(
        mcpClients,
        isScratchpadEnabled() ? getScratchpadDir() : undefined,
      ),
    }

    // When SDK caller provides custom system prompt AND CLAUDE_COWORK_MEMORY_PATH_OVERRIDE is set,
    // inject memory-mechanics prompt. Env is explicit opt-in signal that caller has configured
    // memory directory and needs Claude to know how to use it (which Write/Edit tools to call, MEMORY.md filename, loading semantics).
    // Caller can append their own policy text via appendSystemPrompt.
    // 当 SDK 调用者提供自定义系统提示词并且设置了 CLAUDE_COWORK_MEMORY_PATH_OVERRIDE 时，
    // 注入 memory-mechanics 提示词。环境变量是显式选择加入的信号——调用者已配置好
    // memory 目录，需要 Claude 知道如何使用它（调用哪些 Write/Edit 工具、MEMORY.md 文件名、加载语义）。
    // 调用者可以通过 appendSystemPrompt 叠加自己的策略文本。
    const memoryMechanicsPrompt =
      customPrompt !== undefined && hasAutoMemPathOverride()
        ? await loadMemoryPrompt()
        : null

    const systemPrompt = asSystemPrompt([
      ...(customPrompt !== undefined ? [customPrompt] : defaultSystemPrompt),
      ...(memoryMechanicsPrompt ? [memoryMechanicsPrompt] : []),
      ...(appendSystemPrompt ? [appendSystemPrompt] : []),
    ])

    // Register structured output enforcement hook.
    // 注册结构化输出强制执行的功能钩子
    const hasStructuredOutputTool = tools.some(t =>
      toolMatchesName(t, SYNTHETIC_OUTPUT_TOOL_NAME),
    )
    if (jsonSchema && hasStructuredOutputTool) {
      registerStructuredOutputEnforcement(setAppState, getSessionId())
    }

    let processUserInputContext: ProcessUserInputContext = {
      messages: this.mutableMessages,
      // Slash commands that modify the messages array (e.g., /force-snip) call setMessages(fn).
      // In interactive mode, this writes back to AppState; in print mode, we write back to mutableMessages,
      // so the rest of the query loop (push at :389, snapshot at :392) sees the result.
      // The second processUserInputContext below (after slash command handling) keeps it no-op —
      // nothing else calls setMessages after that.
      // 修改消息数组的斜杠命令（如 /force-snip）会调用 setMessages(fn)。
      // 在交互模式下，这会写回 AppState；在 print 模式下，我们写回 mutableMessages，
      // 这样查询循环的其余部分（:389 的 push、:392 的 snapshot）就能看到结果。
      // 下面的第二个 processUserInputContext（斜杠命令处理后）保持 no-op ——
      // 那之后没有其他地方调用 setMessages。
      setMessages: fn => {
        this.mutableMessages = fn(this.mutableMessages)
      },
      onChangeAPIKey: () => {},
      handleElicitation: this.config.handleElicitation,
      options: {
        commands,
        debug: false, // we use stdout, so don't want to clobber it
        tools,
        verbose,
        mainLoopModel: initialMainLoopModel,
        thinkingConfig: initialThinkingConfig,
        mcpClients,
        mcpResources: {},
        ideInstallationStatus: null,
        isNonInteractiveSession: true,
        customSystemPrompt,
        appendSystemPrompt,
        agentDefinitions: { activeAgents: agents, allAgents: [] },
        theme: resolveThemeSetting(getGlobalConfig().theme),
        maxBudgetUsd,
      },
      getAppState,
      setAppState,
      abortController: this.abortController,
      readFileState: this.readFileState,
      nestedMemoryAttachmentTriggers: new Set<string>(),
      loadedNestedMemoryPaths: this.loadedNestedMemoryPaths,
      dynamicSkillDirTriggers: new Set<string>(),
      discoveredSkillNames: this.discoveredSkillNames,
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: (
        updater: (prev: FileHistoryState) => FileHistoryState,
      ) => {
        setAppState(prev => {
          const updated = updater(prev.fileHistory)
          if (updated === prev.fileHistory) return prev
          return { ...prev, fileHistory: updated }
        })
      },
      updateAttributionState: (
        updater: (prev: AttributionState) => AttributionState,
      ) => {
        setAppState(prev => {
          const updated = updater(prev.attribution)
          if (updated === prev.attribution) return prev
          return { ...prev, attribution: updated }
        })
      },
      setSDKStatus,
    }

    // Handle orphaned permission (once per engine lifecycle)
    // 处理孤立的权限（每个引擎生命周期只执行一次）
    if (orphanedPermission && !this.hasHandledOrphanedPermission) {
      this.hasHandledOrphanedPermission = true
      for await (const message of handleOrphanedPermission(
        orphanedPermission,
        tools,
        this.mutableMessages,
        processUserInputContext,
      )) {
        yield message
      }
    }

    const {
      messages: messagesFromUserInput,
      shouldQuery,
      allowedTools,
      model: modelFromUserInput,
      resultText,
    } = await processUserInput({
      input: prompt,
      mode: 'prompt',
      setToolJSX: () => {},
      context: {
        ...processUserInputContext,
        messages: this.mutableMessages,
      },
      messages: this.mutableMessages,
      uuid: options?.uuid,
      isMeta: options?.isMeta,
      querySource: 'sdk',
    })

    // Push new messages, including user input and any attachments
    // 推入新消息，包括用户输入和任何附件
    this.mutableMessages.push(...messagesFromUserInput)

    // Update args to reflect changes after processing slash commands
    // 更新参数以反映处理斜杠命令后的变更
    const messages = [...this.mutableMessages]

    // Persist user messages to transcript file before entering the query loop. The for-await below
    // only calls recordTranscript when ask() yields assistant/user/compact_boundary messages —
    // which doesn't happen until the API responds. If the process is killed before then (e.g., user clicks
    // stop in cowork a few seconds after sending), the transcript file only has queue operation entries;
    // getLastSessionLog filters these out, returning null, and --resume fails with "No conversation found".
    // Writing now makes the transcript recoverable from the moment the user message is accepted,
    // even if no API response is ever received.
    //
    // --bare / SIMPLE mode: fire-and-forget. Script invocations don't --resume after being killed mid-request.
    // The await is ~4ms on SSD, ~30ms under disk contention — the largest controllable overhead in the
    // critical path after module load. Transcript is still written (for post-hoc debugging); just not blocking.
    // 在进入查询循环之前，将用户消息持久化到记录文件。下面的 for-await
    // 只在 ask() yield assistant/user/compact_boundary 消息时才调用 recordTranscript ——
    // 这要等到 API 响应才会发生。如果在此之前进程被终止（例如用户在 cowork 中发送几秒后点击停止），
    // 记录文件里就只剩下队列操作条目；getLastSessionLog 会过滤掉这些，返回 null，
    // --resume 会失败并提示 "No conversation found"。现在写入可以让记录文件从用户消息被接受的那一刻起就可恢复，
    // 即使从未收到 API 响应。
    //
    // --bare / SIMPLE 模式：发射后不管。脚本调用不会在请求中途被终止后 --resume。
    // await 在 SSD 上约 4ms，磁盘争用时约 30ms —— 这是模块加载后可控制的关键路径中最大的开销。
    // 记录文件仍会写入（用于事后调试）；只是不阻塞。
    if (persistSession && messagesFromUserInput.length > 0) {
      const transcriptPromise = recordTranscript(messages)
      if (isBareMode()) {
        void transcriptPromise
      } else {
        await transcriptPromise
        if (
          isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
          isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
        ) {
          await flushSessionStorage()
        }
      }
    }

    // Messages to ack after filtering for recordability
    // 过滤记录后需要确认的消息
    const replayableMessages = messagesFromUserInput.filter(
      msg =>
        (msg.type === 'user' &&
          !msg.isMeta && // 跳过合成的警告消息
          !msg.toolUseResult && // 跳过工具结果（它们会从查询中确认）
          messageSelector().selectableUserMessagesFilter(msg)) || // 跳过非用户 authored 消息（任务通知等）
        (msg.type === 'system' && msg.subtype === 'compact_boundary'), // 总是确认压缩边界
    )
    const messagesToAck = replayUserMessages ? replayableMessages : []

    // Update ToolPermissionContext based on user input handling (if necessary)
    // 根据用户输入处理更新 ToolPermissionContext（如有必要）
    setAppState(prev => ({
      ...prev,
      toolPermissionContext: {
        ...prev.toolPermissionContext,
        alwaysAllowRules: {
          ...prev.toolPermissionContext.alwaysAllowRules,
          command: allowedTools,
        },
      },
    }))

    const mainLoopModel = modelFromUserInput ?? initialMainLoopModel

    // Recreated after prompt processing to get updated messages and model (from slash commands).
    // 处理提示词后重新创建，以获取更新后的消息和模型（来自斜杠命令）。
    processUserInputContext = {
      messages,
      setMessages: () => {},
      onChangeAPIKey: () => {},
      handleElicitation: this.config.handleElicitation,
      options: {
        commands,
        debug: false,
        tools,
        verbose,
        mainLoopModel,
        thinkingConfig: initialThinkingConfig,
        mcpClients,
        mcpResources: {},
        ideInstallationStatus: null,
        isNonInteractiveSession: true,
        customSystemPrompt,
        appendSystemPrompt,
        theme: resolveThemeSetting(getGlobalConfig().theme),
        agentDefinitions: { activeAgents: agents, allAgents: [] },
        maxBudgetUsd,
      },
      getAppState,
      setAppState,
      abortController: this.abortController,
      readFileState: this.readFileState,
      nestedMemoryAttachmentTriggers: new Set<string>(),
      loadedNestedMemoryPaths: this.loadedNestedMemoryPaths,
      dynamicSkillDirTriggers: new Set<string>(),
      discoveredSkillNames: this.discoveredSkillNames,
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: processUserInputContext.updateFileHistoryState,
      updateAttributionState: processUserInputContext.updateAttributionState,
      setSDKStatus,
    }

    headlessProfilerCheckpoint('before_skills_plugins')
    // Cache-only: headless/SDK/CCR startup must not block on network for reference-tracked plugins.
    // CCR populates cache before this run via CLAUDE_CODE_SYNC_PLUGIN_INSTALL (headlessPluginInstall)
    // or CLAUDE_CODE_PLUGIN_SEED_DIR; SDK callers needing fresh sources can call /reload-plugins.
    // 仅缓存：无头/SDK/CCR 启动绝不能因为引用追踪的插件而阻塞网络。
    // CCR 在此运行前通过 CLAUDE_CODE_SYNC_PLUGIN_INSTALL (headlessPluginInstall)
    // 或 CLAUDE_CODE_PLUGIN_SEED_DIR 填充缓存；需要最新源的 SDK 调用者可以调用 /reload-plugins。
    const [skills, { enabled: enabledPlugins }] = await Promise.all([
      getSlashCommandToolSkills(getCwd()),
      loadAllPluginsCacheOnly(),
    ])
    headlessProfilerCheckpoint('after_skills_plugins')

    yield buildSystemInitMessage({
      tools,
      mcpClients,
      model: mainLoopModel,
      permissionMode: initialAppState.toolPermissionContext
        .mode as PermissionMode, // TODO: avoid the cast
      commands,
      agents,
      skills,
      plugins: enabledPlugins,
      fastMode: initialAppState.fastMode,
    })

    // Track system message yield time for headless latency tracking
    // 记录系统消息 yield 的时间，用于无头延迟追踪
    headlessProfilerCheckpoint('system_message_yielded')

    if (!shouldQuery) {
        // Return result from local slash command. Use messagesFromUserInput (not replayableMessages) to get command output,
        // since selectableUserMessagesFilter excludes local-command-stdout tags.
        // 返回本地斜杠命令的结果。使用 messagesFromUserInput（而非 replayableMessages）获取命令输出，
        // 因为 selectableUserMessagesFilter 会排除 local-command-stdout 标签。
      for (const msg of messagesFromUserInput) {
        if (
          msg.type === 'user' &&
          typeof msg.message.content === 'string' &&
          (msg.message.content.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
            msg.message.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`) ||
            msg.isCompactSummary)
        ) {
          yield {
            type: 'user',
            message: {
              ...msg.message,
              content: stripAnsi(msg.message.content),
            },
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: msg.uuid,
            timestamp: msg.timestamp,
            isReplay: !msg.isCompactSummary,
            isSynthetic: msg.isMeta || msg.isVisibleInTranscriptOnly,
          } as SDKUserMessageReplay
        }

        // Local command output — yield as synthetic assistant message so RC renders it as assistant-style text, not user bubble.
        // Emitted as assistant (not a dedicated SDKLocalCommandOutputMessage system subtype)
        // so mobile clients + session-ingress can parse it.
        // 本地命令输出 —— 作为合成的 assistant 消息 yield，这样 RC 会将其渲染为助手风格的文本而非用户气泡。
        // 作为 assistant 发出（而非专用的 SDKLocalCommandOutputMessage 系统子类型），
        // 以便移动客户端 + session-ingress 可以解析它。
        if (
          msg.type === 'system' &&
          msg.subtype === 'local_command' &&
          typeof msg.content === 'string' &&
          (msg.content.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
            msg.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`))
        ) {
          yield localCommandOutputToSDKAssistantMessage(msg.content, msg.uuid)
        }

        if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
          yield {
            type: 'system',
            subtype: 'compact_boundary' as const,
            session_id: getSessionId(),
            uuid: msg.uuid,
            compact_metadata: toSDKCompactMetadata(msg.compactMetadata),
          } as SDKCompactBoundaryMessage
        }
      }

      if (persistSession) {
        await recordTranscript(messages)
        if (
          isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
          isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
        ) {
          await flushSessionStorage()
        }
      }

      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        num_turns: messages.length - 1,
        result: resultText ?? '',
        stop_reason: null,
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        uuid: randomUUID(),
      }
      return
    }

    if (fileHistoryEnabled() && persistSession) {
      messagesFromUserInput
        .filter(messageSelector().selectableUserMessagesFilter)
        .forEach(message => {
          void fileHistoryMakeSnapshot(
            (updater: (prev: FileHistoryState) => FileHistoryState) => {
              setAppState(prev => ({
                ...prev,
                fileHistory: updater(prev.fileHistory),
              }))
            },
            message.uuid,
          )
        })
    }

    // Track current message usage (reset on each message_start)
    // 追踪当前消息用量（每次 message_start 时重置）
    let currentMessageUsage: NonNullableUsage = EMPTY_USAGE
    let turnCount = 1
    let hasAcknowledgedInitialMessages = false
    // Track structured output from StructuredOutput tool calls
    // 追踪 StructuredOutput 工具调用的结构化输出
    let structuredOutputFromTool: unknown
    // Track the last stop_reason from assistant messages
    // 追踪 assistant 消息的最后 stop_reason
    let lastStopReason: string | null = null
    // Reference-based watermark so error_during_execution's errors[] is turn-scoped.
    // Length-based indexing breaks when the 100-entry ring buffer shifts during a turn — indices slide.
    // If this entry gets rotated out, lastIndexOf returns -1 and we include everything (safe fallback).
    // 基于引用的水印，使 error_during_execution 的 errors[] 是轮次作用域的。
    // 基于长度的索引在轮次期间 100 条环形缓冲区 shift() 时会失效 —— 索引会滑动。
    // 如果此条目被轮转出去，lastIndexOf 返回 -1，我们包含所有内容（安全的回退方案）。
    const errorLogWatermark = getInMemoryErrors().at(-1)
    // Snapshot count before this query for delta-based retry limiting
    // 在此查询前快照计数，用于基于增量的重试限制
    const initialStructuredOutputCalls = jsonSchema
      ? countToolCalls(this.mutableMessages, SYNTHETIC_OUTPUT_TOOL_NAME)
      : 0

    for await (const message of query({
      messages,
      systemPrompt,
      userContext,
      systemContext,
      canUseTool: wrappedCanUseTool,
      toolUseContext: processUserInputContext,
      fallbackModel,
      querySource: 'sdk',
      maxTurns,
      taskBudget,
    })) {
        // Record assistant, user, and compact_boundary messages
        // 记录 assistant、user 和 compact_boundary 消息
      if (
        message.type === 'assistant' ||
        message.type === 'user' ||
        (message.type === 'system' && message.subtype === 'compact_boundary')
      ) {
        // Before writing compact boundary, flush all in-memory-only messages up to the preservedSegment tail.
        // Attachments and progress are now logged inline (see switch case below), but this flush is still important
        // for preservedSegment tail traversal. If an SDK subprocess restarts before this (claude-desktop terminates
        // between turns), tailUuid points to a message never written →
        // applyPreservedSegmentRelinks's tail-to-head traversal fails → returns without trimming →
        // resume loads full pre-compact history.
        // 在写入压缩边界之前，刷新所有仅内存的消息直到 preservedSegment 尾部。
        // 附件和进度现在会内联记录（见下面的 switch case），但这个刷新对 preservedSegment 尾部遍历仍然重要。
        // 如果 SDK 子进程在此之前重启（claude-desktop 在轮次之间终止），tailUuid 指向一个从未写入的消息 →
        // applyPreservedSegmentRelinks 的尾部→头部遍历失败 → 返回而不修剪 →
        // resume 会加载完整的压缩前历史。
        if (
          persistSession &&
          message.type === 'system' &&
          message.subtype === 'compact_boundary'
        ) {
          const tailUuid = message.compactMetadata?.preservedSegment?.tailUuid
          if (tailUuid) {
            const tailIdx = this.mutableMessages.findLastIndex(
              m => m.uuid === tailUuid,
            )
            if (tailIdx !== -1) {
              await recordTranscript(this.mutableMessages.slice(0, tailIdx + 1))
            }
          }
        }
        messages.push(message)
        if (persistSession) {
          // Fire-and-forget for assistant messages. claude.ts yields one assistant message per content block,
          // then mutates the last one's message.usage/stop_reason on message_delta —
          // relying on the write queue's 100ms delay jsonStringify. Awaiting here would block ask()'s generator,
          // preventing message_delta from running until all blocks are consumed; the drains timer (starting from block 1) would expire first.
          // Interactive CC doesn't have this issue because useLogMessages.ts also fire-and-forgets.
          // enqueueWrite is order-preserving, so fire-and-forget here is safe.
          // assistant 消息发射后不管。claude.ts 每个 content block yield 一个 assistant 消息，
          // 然后在 message_delta 时修改最后一个的 message.usage/stop_reason ——
          // 依赖写入队列 100ms 的延迟 jsonStringify。在这里 await 会阻塞 ask() 的生成器，
          // 导致 message_delta 直到所有 block 被消费后才能运行； drains 计时器（从 block 1 开始）会先到期。
          // 交互式 CC 不会遇到这个问题，因为 useLogMessages.ts 也是发射后不管。
          // enqueueWrite 是保序的，所以这里发射后不管是安全的。
          if (message.type === 'assistant') {
            void recordTranscript(messages)
          } else {
            await recordTranscript(messages)
          }
        }

        // Ack initial user messages after first recording
        // 首次记录后确认初始用户消息
        if (!hasAcknowledgedInitialMessages && messagesToAck.length > 0) {
          hasAcknowledgedInitialMessages = true
          for (const msgToAck of messagesToAck) {
            if (msgToAck.type === 'user') {
              yield {
                type: 'user',
                message: msgToAck.message,
                session_id: getSessionId(),
                parent_tool_use_id: null,
                uuid: msgToAck.uuid,
                timestamp: msgToAck.timestamp,
                isReplay: true,
              } as SDKUserMessageReplay
            }
          }
        }
      }

      if (message.type === 'user') {
        turnCount++
      }

      switch (message.type) {
        case 'tombstone':
          // Tombstone messages are control signals for message deletion, skip them
          // Tombstone 消息是用于删除消息的控制信号，跳过它们
          break
        case 'assistant':
          // Capture stop_reason if already set (synthetic messages). For streaming responses,
          // this is null at content_block_stop; the real value arrives via message_delta (handled below).
          // 如果已设置 stop_reason 则捕获（合成消息）。对于流式响应，
          // 在 content_block_stop 时这是 null；真正的值通过 message_delta 到达（在下面处理）。
          if (message.message.stop_reason != null) {
            lastStopReason = message.message.stop_reason
          }
          this.mutableMessages.push(message)
          yield* normalizeMessage(message)
          break
        case 'progress':
          this.mutableMessages.push(message)
          // Inline logging so the dedup loop in next ask() call sees it as already logged.
          // Without this, delayed progress interleaves with tool_results already logged in mutableMessages,
          // and the dedup traversal freezes startingParentUuid on the wrong message — causing chain forks,
          // orphaning conversations on resume.
          // 内联记录，这样下次 ask() 调用中的去重循环就能看到它已记录。
          // 没有这个，延迟的进度会与 mutableMessages 中已记录的 tool_results 交错，
          // 去重遍历会把 startingParentUuid 冻结在错误的消息上 —— 导致链分叉，
          // 恢复时会孤儿化对话。
          if (persistSession) {
            messages.push(message)
            void recordTranscript(messages)
          }
          yield* normalizeMessage(message)
          break
        case 'user':
          this.mutableMessages.push(message)
          yield* normalizeMessage(message)
          break
        case 'stream_event':
          if (message.event.type === 'message_start') {
            // Reset current message usage for the new message
            // 为新消息重置当前消息用量
            currentMessageUsage = EMPTY_USAGE
            currentMessageUsage = updateUsage(
              currentMessageUsage,
              message.event.message.usage,
            )
          }
          if (message.event.type === 'message_delta') {
            currentMessageUsage = updateUsage(
              currentMessageUsage,
              message.event.usage,
            )
            // Capture stop_reason from message_delta. Assistant messages yield at content_block_stop
            // with stop_reason=null; the real value only arrives here (see claude.ts message_delta handler).
            // Without this, result.stop_reason is always null.
            // 从 message_delta 捕获 stop_reason。assistant 消息在 content_block_stop 时 yield，
            // stop_reason=null；真正的值只在这里到达（见 claude.ts message_delta 处理器）。
            // 没有这个，result.stop_reason 总是 null。
            if (message.event.delta.stop_reason != null) {
              lastStopReason = message.event.delta.stop_reason
            }
          }
          if (message.event.type === 'message_stop') {
            // Accumulate current message usage into total
            // 将当前消息用量累加到总量
            this.totalUsage = accumulateUsage(
              this.totalUsage,
              currentMessageUsage,
            )
          }

          if (includePartialMessages) {
            yield {
              type: 'stream_event' as const,
              event: message.event,
              session_id: getSessionId(),
              parent_tool_use_id: null,
              uuid: randomUUID(),
            }
          }

          break
        case 'attachment':
          this.mutableMessages.push(message)
          // Inline logging (same reason as progress above).
          // 内联记录（原因同上面的 progress）。
          if (persistSession) {
            messages.push(message)
            void recordTranscript(messages)
          }

          // Extract structured output from StructuredOutput tool call
          // 从 StructuredOutput 工具调用中提取结构化输出
          if (message.attachment.type === 'structured_output') {
            structuredOutputFromTool = message.attachment.data
          }
          // Handle max turns reached signal from query.ts
          // 处理来自 query.ts 的达到最大轮次信号
          else if (message.attachment.type === 'max_turns_reached') {
            if (persistSession) {
              if (
                isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
                isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
              ) {
                await flushSessionStorage()
              }
            }
            yield {
              type: 'result',
              subtype: 'error_max_turns',
              duration_ms: Date.now() - startTime,
              duration_api_ms: getTotalAPIDuration(),
              is_error: true,
              num_turns: message.attachment.turnCount,
              stop_reason: lastStopReason,
              session_id: getSessionId(),
              total_cost_usd: getTotalCost(),
              usage: this.totalUsage,
              modelUsage: getModelUsage(),
              permission_denials: this.permissionDenials,
              fast_mode_state: getFastModeState(
                mainLoopModel,
                initialAppState.fastMode,
              ),
              uuid: randomUUID(),
              errors: [
                `Reached maximum number of turns (${message.attachment.maxTurns})`,
              ],
            }
            return
          }
          // Yield queued_command attachment as SDK user message replay
          // 将 queued_command 附件作为 SDK 用户消息重放 yield
          else if (
            replayUserMessages &&
            message.attachment.type === 'queued_command'
          ) {
            yield {
              type: 'user',
              message: {
                role: 'user' as const,
                content: message.attachment.prompt,
              },
              session_id: getSessionId(),
              parent_tool_use_id: null,
              uuid: message.attachment.source_uuid || message.uuid,
              timestamp: message.timestamp,
              isReplay: true,
            } as SDKUserMessageReplay
          }
          break
        case 'stream_request_start':
          // Don't yield stream request start messages
          // 不 yield 流请求开始消息
          break
        case 'system': {
          // Snip boundary: replay on our store to remove zombie messages and stale markers.
          // The yielded boundary is a signal, not data to push — replay produces its own equivalent boundary.
          // Without this, markers persist and re-trigger every turn, mutableMessages never shrinks
          // (memory leak in long-running SDK sessions). Subtype check is inside the injected callback,
          // so feature-gated strings don't appear in this file (excluded-strings check).
          // Snip 边界：在我们的存储上重放以移除僵尸消息和过期标记。
          // yield 的边界是一个信号，不是要推送的数据 —— 重放会产生自己的等效边界。
          // 没有这个，标记会持久存在并在每个轮次重复触发，mutableMessages 永远不会收缩
          // （长时间 SDK 会话中的内存泄漏）。子类型检查在注入的回调内部，
          // 这样功能门控的字符串就不会出现在这个文件中（excluded-strings 检查）。
          const snipResult = this.config.snipReplay?.(
            message,
            this.mutableMessages,
          )
          if (snipResult !== undefined) {
            if (snipResult.executed) {
              this.mutableMessages.length = 0
              this.mutableMessages.push(...snipResult.messages)
            }
            break
          }
          this.mutableMessages.push(message)
          // Yield compact boundary message to SDK
          // 将压缩边界消息 yield 给 SDK
          if (
            message.subtype === 'compact_boundary' &&
            message.compactMetadata
          ) {
            // Release pre-compact messages for GC. The boundary was just pushed, so it's the last element.
            // query.ts internally uses getMessagesAfterCompactBoundary(), so only post-boundary messages are needed after this.
            // 释放压缩前的消息以供 GC。边界刚刚被推入，所以它是最后一个元素。
            // query.ts 内部已使用 getMessagesAfterCompactBoundary()，所以之后只需要边界后的消息。
            const mutableBoundaryIdx = this.mutableMessages.length - 1
            if (mutableBoundaryIdx > 0) {
              this.mutableMessages.splice(0, mutableBoundaryIdx)
            }
            const localBoundaryIdx = messages.length - 1
            if (localBoundaryIdx > 0) {
              messages.splice(0, localBoundaryIdx)
            }

            yield {
              type: 'system',
              subtype: 'compact_boundary' as const,
              session_id: getSessionId(),
              uuid: message.uuid,
              compact_metadata: toSDKCompactMetadata(message.compactMetadata),
            }
          }
          if (message.subtype === 'api_error') {
            yield {
              type: 'system',
              subtype: 'api_retry' as const,
              attempt: message.retryAttempt,
              max_retries: message.maxRetries,
              retry_delay_ms: message.retryInMs,
              error_status: message.error.status ?? null,
              error: categorizeRetryableAPIError(message.error),
              session_id: getSessionId(),
              uuid: message.uuid,
            }
          }
          // Don't yield other system messages in headless mode
          // 在无头模式下不 yield 其他系统消息
          break
        }
        case 'tool_use_summary':
          // Yield tool use summary message to SDK
        // 将工具使用摘要消息 yield 给 SDK
          yield {
            type: 'tool_use_summary' as const,
            summary: message.summary,
            preceding_tool_use_ids: message.precedingToolUseIds,
            session_id: getSessionId(),
            uuid: message.uuid,
          }
          break
      }

      // Check if we've exceeded the USD budget
      // 检查是否超出 USD 预算
      if (maxBudgetUsd !== undefined && getTotalCost() >= maxBudgetUsd) {
        if (persistSession) {
          if (
            isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
            isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
          ) {
            await flushSessionStorage()
          }
        }
        yield {
          type: 'result',
          subtype: 'error_max_budget_usd',
          duration_ms: Date.now() - startTime,
          duration_api_ms: getTotalAPIDuration(),
          is_error: true,
          num_turns: turnCount,
          stop_reason: lastStopReason,
          session_id: getSessionId(),
          total_cost_usd: getTotalCost(),
          usage: this.totalUsage,
          modelUsage: getModelUsage(),
          permission_denials: this.permissionDenials,
          fast_mode_state: getFastModeState(
            mainLoopModel,
            initialAppState.fastMode,
          ),
          uuid: randomUUID(),
          errors: [`Reached maximum budget ($${maxBudgetUsd})`],
        }
        return
      }

      // Check if we've exceeded structured output retry limit (only check on user messages)
      // 检查是否超出结构化输出重试限制（仅在用户消息时检查）
      if (message.type === 'user' && jsonSchema) {
        const currentCalls = countToolCalls(
          this.mutableMessages,
          SYNTHETIC_OUTPUT_TOOL_NAME,
        )
        const callsThisQuery = currentCalls - initialStructuredOutputCalls
        const maxRetries = parseInt(
          process.env.MAX_STRUCTURED_OUTPUT_RETRIES || '5',
          10,
        )
        if (callsThisQuery >= maxRetries) {
          if (persistSession) {
            if (
              isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
              isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
            ) {
              await flushSessionStorage()
            }
          }
          yield {
            type: 'result',
            subtype: 'error_max_structured_output_retries',
            duration_ms: Date.now() - startTime,
            duration_api_ms: getTotalAPIDuration(),
            is_error: true,
            num_turns: turnCount,
            stop_reason: lastStopReason,
            session_id: getSessionId(),
            total_cost_usd: getTotalCost(),
            usage: this.totalUsage,
            modelUsage: getModelUsage(),
            permission_denials: this.permissionDenials,
            fast_mode_state: getFastModeState(
              mainLoopModel,
              initialAppState.fastMode,
            ),
            uuid: randomUUID(),
            errors: [
              `Failed to provide valid structured output after ${maxRetries} attempts`,
            ],
          }
          return
        }
      }
    }

    // Stop hooks yield progress/attachment messages after assistant response (via yield* handleStopHooks in query.ts).
    // Due to #23537 inlining these pushes to `messages`, last(messages) may be progress/attachment instead of assistant —
    // causing the textResult extraction below to return '', and -p mode outputting blank lines.
    // Whitelist to assistant|user: isResultSuccessful handles both cases
    // (user with all tool_result blocks is also a valid successful termination state).
    // Stop 钩子在 assistant 响应之后 yield progress/attachment 消息（通过 query.ts 中的 yield* handleStopHooks）。
    // 由于 #23537 将这些内联推入 `messages`，last(messages) 可能是 progress/attachment 而非 assistant ——
    // 这会导致下面的 textResult 提取返回 ''，-p 模式输出空行。
    // 白名单限定为 assistant|user：isResultSuccessful 处理这两种情况
    //（全是 tool_result block 的 user 也是有效的成功终止状态）。
    const result = messages.findLast(
      m => m.type === 'assistant' || m.type === 'user',
    )
    // Capture for error_during_execution diagnostics — isResultSuccessful is a type predicate (message is Message),
    // so inside the false branch `result` is narrowed to never, and these accesses don't type-check.
    // 为 error_during_execution 诊断捕获 —— isResultSuccessful 是一个类型谓词 (message is Message)，
    // 所以在 false 分支内 `result` 收窄为 never，这些访问无法通过类型检查。
    const edeResultType = result?.type ?? 'undefined'
    const edeLastContentType =
      result?.type === 'assistant'
        ? (last(result.message.content)?.type ?? 'none')
        : 'n/a'

    // Flush buffered transcript writes before yielding result. Desktop app terminates the CLI process
    // immediately after receiving the result message, so any unflushed writes are lost.
    // 在 yield 结果之前刷新缓冲的记录写入。桌面应用在收到结果消息后会立即终止 CLI 进程，
    // 所以任何未刷新的写入都会丢失。
    if (persistSession) {
      if (
        isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
        isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
      ) {
        await flushSessionStorage()
      }
    }

    if (!isResultSuccessful(result, lastStopReason)) {
      yield {
        type: 'result',
        subtype: 'error_during_execution',
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        is_error: true,
        num_turns: turnCount,
        stop_reason: lastStopReason,
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        uuid: randomUUID(),
        // Diagnostic prefix: these are what isResultSuccessful() checks — if result type is not
        // assistant-with-text/thinking or user-with-tool_result, and stop_reason is not end_turn,
        // that's what triggered this branch. errors[] is turn-scoped via watermark;
        // previously it dumped the entire process's logError buffer (ripgrep timeouts, ENOENT, etc.).
        // 诊断前缀：这些是 isResultSuccessful() 检查的内容 —— 如果结果类型不是
        // assistant-with-text/thinking 或 user-with-tool_result，且 stop_reason 不是 end_turn，
        // 这就是触发此分支的原因。errors[] 通过水印是轮次作用域的；
        // 之前它会转储整个进程的 logError 缓冲区（ripgrep 超时、ENOENT 等）。
        errors: (() => {
          const all = getInMemoryErrors()
          const start = errorLogWatermark
            ? all.lastIndexOf(errorLogWatermark) + 1
            : 0
          return [
            `[ede_diagnostic] result_type=${edeResultType} last_content_type=${edeLastContentType} stop_reason=${lastStopReason}`,
            ...all.slice(start).map(_ => _.error),
          ]
        })(),
      }
      return
    }

    // Extract text result based on message type
    // 根据消息类型提取文本结果
    let textResult = ''
    let isApiError = false

    if (result.type === 'assistant') {
      const lastContent = last(result.message.content)
      if (
        lastContent?.type === 'text' &&
        !SYNTHETIC_MESSAGES.has(lastContent.text)
      ) {
        textResult = lastContent.text
      }
      isApiError = Boolean(result.isApiErrorMessage)
    }

    yield {
      type: 'result',
      subtype: 'success',
      is_error: isApiError,
      duration_ms: Date.now() - startTime,
      duration_api_ms: getTotalAPIDuration(),
      num_turns: turnCount,
      result: textResult,
      stop_reason: lastStopReason,
      session_id: getSessionId(),
      total_cost_usd: getTotalCost(),
      usage: this.totalUsage,
      modelUsage: getModelUsage(),
      permission_denials: this.permissionDenials,
      structured_output: structuredOutputFromTool,
      fast_mode_state: getFastModeState(
        mainLoopModel,
        initialAppState.fastMode,
      ),
      uuid: randomUUID(),
    }
  }

  interrupt(): void {
    this.abortController.abort()
  }

  getMessages(): readonly Message[] {
    return this.mutableMessages
  }

  getReadFileState(): FileStateCache {
    return this.readFileState
  }

  getSessionId(): string {
    return getSessionId()
  }

  setModel(model: string): void {
    this.config.userSpecifiedModel = model
  }
}

/**
 * Sends a single prompt to the Claude API and returns the response.
 * Assumes claude is being used non-interactively — will not request permissions or further input from the user.
 *
 * Convenience wrapper around QueryEngine for one-shot usage.
 *
 * 向 Claude API 发送单个提示词并返回响应。
 * 假设 claude 以非交互方式使用 —— 不会向用户请求权限或进一步输入。
 *
 * QueryEngine 的便捷封装，用于一次性使用场景。
 */
export async function* ask({
  commands,
  prompt,
  promptUuid,
  isMeta,
  cwd,
  tools,
  mcpClients,
  verbose = false,
  thinkingConfig,
  maxTurns,
  maxBudgetUsd,
  taskBudget,
  canUseTool,
  mutableMessages = [],
  getReadFileCache,
  setReadFileCache,
  customSystemPrompt,
  appendSystemPrompt,
  userSpecifiedModel,
  fallbackModel,
  jsonSchema,
  getAppState,
  setAppState,
  abortController,
  replayUserMessages = false,
  includePartialMessages = false,
  handleElicitation,
  agents = [],
  setSDKStatus,
  orphanedPermission,
}: {
  commands: Command[]
  prompt: string | Array<ContentBlockParam>
  promptUuid?: string
  isMeta?: boolean
  cwd: string
  tools: Tools
  verbose?: boolean
  mcpClients: MCPServerConnection[]
  thinkingConfig?: ThinkingConfig
  maxTurns?: number
  maxBudgetUsd?: number
  taskBudget?: { total: number }
  canUseTool: CanUseToolFn
  mutableMessages?: Message[]
  customSystemPrompt?: string
  appendSystemPrompt?: string
  userSpecifiedModel?: string
  fallbackModel?: string
  jsonSchema?: Record<string, unknown>
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  getReadFileCache: () => FileStateCache
  setReadFileCache: (cache: FileStateCache) => void
  abortController?: AbortController
  replayUserMessages?: boolean
  includePartialMessages?: boolean
  handleElicitation?: ToolUseContext['handleElicitation']
  agents?: AgentDefinition[]
  setSDKStatus?: (status: SDKStatus) => void
  orphanedPermission?: OrphanedPermission
}): AsyncGenerator<SDKMessage, void, unknown> {
  const engine = new QueryEngine({
    cwd,
    tools,
    commands,
    mcpClients,
    agents,
    canUseTool,
    getAppState,
    setAppState,
    initialMessages: mutableMessages,
    readFileCache: cloneFileStateCache(getReadFileCache()),
    customSystemPrompt,
    appendSystemPrompt,
    userSpecifiedModel,
    fallbackModel,
    thinkingConfig,
    maxTurns,
    maxBudgetUsd,
    taskBudget,
    jsonSchema,
    verbose,
    handleElicitation,
    replayUserMessages,
    includePartialMessages,
    setSDKStatus,
    abortController,
    orphanedPermission,
    ...(feature('HISTORY_SNIP')
      ? {
          snipReplay: (yielded: Message, store: Message[]) => {
            if (!snipProjection!.isSnipBoundaryMessage(yielded))
              return undefined
            return snipModule!.snipCompactIfNeeded(store, { force: true })
          },
        }
      : {}),
  })

  try {
    yield* engine.submitMessage(prompt, {
      uuid: promptUuid,
      isMeta,
    })
  } finally {
    setReadFileCache(engine.getReadFileState())
  }
}
