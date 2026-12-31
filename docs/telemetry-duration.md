# TokTaken 运行时长采集与统计口径规范

本文定义 TokTaken 在 Harness 采集端、共享契约层、时序存储驱动（PostgreSQL / 未来 Apache Doris）以及组织总览接口中关于 **Turn / Request 运行时长（`durationMs`）** 的可靠性判定、零值语义、异常封顶与聚合口径。

---

## 1. 核心约定：`durationMs = 0` 表示“时长不可靠或未知”

当采集端无法获得某个 Turn 或 Request 的可靠耗时（例如历史日志回溯缺少结束时间戳）时，**必须上报 `durationMs = 0`**，同时保留 `startedAt`、`endedAt` 以及完整的 Token、费用与计数信息。

| 统计维度 | `durationMs = 0` 的记录是否计入 | 说明 |
| --- | --- | --- |
| 总 Token、各类型 Token 构成、预估费用 | **计入** | Token 与费用核算不依赖耗时 |
| 轮次数（`turnCount`）、请求数（`requestCount`）、时间分桶 | **计入** | 按 `endedAt` / `occurredAt` 正常归桶 |
| 活跃人数（`activeUserCount` / `activeMemberCount`）、个人排名 | **计入** | 只要有 Token/请求活动即视为活跃 |
| 总运行时长（`totalTurnDurationMs`） | **不计入** | 存储层过滤 `duration_ms > 0` |
| 平均轮次时长（`avgTurnDurationMs`）、平均请求延迟（`avgLatencyMs`） | **不计入** | 既不加入分子，也不进入均值分母 |
| 模型有效输出速度（`outputTokensPerSec`） | **不计入** | 仅统计 `duration_ms > 0 AND output_tokens > 0` 的请求，按加权吞吐 `SUM(output_tokens) / (SUM(duration_ms) / 1000)` 计算 |
| 运行时长有效成员数（`activeTurnDurationUserCount` / `activeTurnDurationMemberCount`） | **不计入** | 仅统计至少有 1 条 `duration_ms > 0` Turn 的去重用户，避免无时长历史回溯稀释人均运行时长 |

---

## 2. Harness 采集端规则

### 2.1 Turn 的自然跨度和自主工作时长

`startedAt` 和 `endedAt` 保留宿主记录的自然起止时间。Turn 的 `durationMs` 只计 Agent 自主工作的时间。例如，先工作 3 分钟，等待用户批准 35 天，再工作 2 分钟，仍是同一个 Turn，起止时间相隔 35 天零 5 分钟，工作时长为 `300000` 毫秒。等 10 秒也同样扣除。新的用户提示开启新 Turn。不得借用下一轮的提示时间、历史扫描时间或文件修改时间补齐上一轮时长。

Request 的 `durationMs` 是该请求的延迟，`ttftMs` 是首个 Token 的延迟。只有一个请求时也不能用 Turn 时长填补。缺失时分别记 `0`、`null`。仅有首字时间时可保留 TTFT，不能当作请求完成时间。

实时结束钩子和历史 `sync` 都从同一宿主解析器调用 `packages/harness-core/src/turn-activity.ts`。每个 Turn 单独收集毫秒区间。不再以文件静默 10 分钟为结束标志。等待中的工具或审批不推进持久上报游标。后续有明确结束信号或下一轮提示时，才结算上一轮。旧客户端已上报的前缀仍遵循原有续段 ID 和幂等约定，不回写旧记录。

### 2.2 执行证据、暂停和未知区间

1. 统计推理、首字等待、流式传输、工具和 MCP 执行、构建和测试、仍在运行的子代理，以及有调度记录的自动重试退避。带起止证据的区间不按静默时长截断。40 分钟没有输出的构建、6 分钟的网络等待都完整计入。
2. 通过调用 ID 区分分支。等待人工审批、授权、输入或显式暂停时，只暂停对应分支。明确的全局暂停或休眠停止所有分支。先扣除各分支暂停区间，再对有效区间取并集。三个并发 10 秒的工具合计 10 秒。A 等待审批时，B 的执行仍计入。缺少恢复事件时，暂停持续到该 Turn 结束。时钟倒退不视为恢复。
3. 仅在缺少请求起点或终点且同一轮有相邻观测时，允许 `estimateGapMs` 采用不超过 30 秒的完整间隔。更长的未知间隔取 0，不取前 30 秒。其余无证据的空白不计时。估算不跨任何显式等待。负值、不可解析时间、超出物理范围的区间不计入，保留其他有效片段。
4. 只在宿主保证排除人工等待且其总时长与观测一致时才允许 `native`。目前六种适配器均无此保证。Codex 的 `duration_ms`、Claude Code 的 `turn_duration.durationMs` 不能单独证明工作时间。不得从用户输入、工具输出正文或无日志推断审批、睡眠或恢复。

| Turn 的 `durationSource` | 含义 | 查询传入 `maxTurnDurationMs` 时 |
| --- | --- | --- |
| `derived` | 由有执行证据的区间计算 | 保留完整时长 |
| `native` | 经验证的宿主自主工作时长，预留给明确支持该语义的客户端 | 保留完整时长 |
| `estimated` | 使用了估算，或缺少部分事件、存在长时间无证据的空白 | 仅对单轮正值封顶 |
| `unknown` | 无有效工作区间，采集端发 0 | 0 排除，遇到正值按低置信度封顶 |
| 未提供或 `null` | 旧客户端和历史记录 | 仅对单轮正值封顶 |

### 2.3 各宿主实际可用的证据与限制

| 宿主 | 识别规则 | 局限 |
| --- | --- | --- |
| Codex CLI / App | 按 `task_started`、`turn_context.turn_id`、`task_complete`、`turn_aborted` 分段。读取 `item_completed.started_at_ms/completed_at_ms` 的推理、回答、命令、文件、MCP 等执行时间。按 `call_id` 配对 `function_call` / `custom_tool_call` 与相应输出，识别 `request_user_input`、`request_permissions` 和可用的 `exec_approval_request`、`apply_patch_approval_request`，在执行开始或返回时恢复。 | 日志版本对审批事件的持久化不同。只有用量记录时无法确定请求发出时刻。首请求 TTFT 须与响应边界相符。流式读取只保留调用类型、名称和 ID，丢弃参数与结果。 |
| Claude Code | 用户提示分段，工具结果、压缩摘要不另起一轮。将 `api-request.id` 与 `assistant.requestRef` 配对，按消息 ID 合并流。匹配 `tool_use.id` 与 `tool_result.tool_use_id`。识别 `AskUserQuestion`、`ExitPlanMode`、用户做出的 `permissionDecision` 和 `system.api_error.retryInMs`。 | 仅有人工决策结果而无准确批准时刻时，保守舍弃该工具区间并标记估算。配置自动放行不代表人工等待。旧日志缺少请求引用时只保留流式片段和短间隔估算。 |
| Antigravity | 按 `USER_INPUT` 分段。校验 SQLite `steps.metadata` 与 Token 数，使用创建、首字、完成时间。对齐 `PLANNER_RESPONSE.tool_calls` 与后续 `GENERIC` 步骤，分开推理和工具时间。`ask_question` 等待至后续规划恢复。 | JSONL 通常只有创建时间，工具按步骤顺序对应，缺少独立授权时间。仅最新分段允许用近邻 Stop 时钟估算。继续执行或尚未空闲时延后结算。 |
| Pi | `message.role=user` 分段。使用助手的请求 `durationMs` 或消息时间至写入时间。按 `toolCall.id` 和 `toolResult.toolCallId` 配对，优先使用结果的独立 `durationMs`。 | 扩展可自定义交互工具。识别 `ask_user`、`ask_question`、`request_user_input`、`request_permission`，普通工具内部未记录的审批无法拆分。 |
| OpenCode | 按用户消息分段。读取 v1 `message` 和 v2 `session_message` 的 `time.created/streamed/completed`，以及 v1 `part` 或内嵌工具的 `callID`、`state.time.start/end`。助手耗时截止到首次工具派发。`question` 只暂停自身分支。 | `idle` 标记自然结束，不补齐工作时间。只有消息而缺少工具记录时，无法识别消息内部的隐式权限等待。 |
| OpenClaw（`openclaw`） | 实时插件通过 `model_call_started/ended` 记录单次调用延迟与 TTFT，通过 `before_tool_call/after_tool_call` 按调用 ID 记录自主工具执行并仅暂停对应分支的人工等待工具（`ask_user`、`request_permission`、`request_approval`、`exit_plan_mode` 等）；`agent_end` 优先按每条助手消息汇总并与 `completedTurn.entryId` 对齐。历史 `sync` 读取持久化 SQLite `transcript_events` / 旧版 JSONL 活跃分支并复用同一套 `TurnActivity` 规则与 ID 口径。 | 无消息明细时（如隐私模式或旧版宿主），`llm_output` 最多上报一条 `turn_summary` / `last_call_only` 记录且多调用轮次不伪造单请求耗时；仅存在 `session_windows` 摘要而无 `transcript_events` 时跳过补录，避免编造明细或不稳定 ID；`incognito-openclaw-agent.sqlite` 严禁读取。 |
| DeepSeek Harness（`deepseek-harness`） | 仅历史同步。v4 按 `turn/start` 和 `turn/end` 分段。对 `assistant/message`、`assistant/attempt` 的 `stream` 读取 `time` 或 `time0` 加累计 `dt`。按 `retryId` 配对 `llm/retry` 和 `llm/retry-started`，退避时长以调度延迟为上限。按 `callId` 和 `message.toolCallId` 配对 `tool/call` 和 `tool/result`，按审批 ID 关联 `approval/asked` 和 `approval/decided`。同轮本会话的 `job/settled` 使用 `startedAt` 和 `finishedAt`。`compaction/start` 到 `compaction/summary` 计入请求，至 `compaction/end` 计入轮次。 | `ask_user_question` 和 `exit_plan_mode` 视为等待用户。审批缺少调用 ID 时保守暂停所有分支。工具内未记录的等待无法拆分。`step/start` 不代表请求发出时间，不上报 TTFT。只有开头 `block-start` 时，至本次结算的短间隔仅可用于估算 Turn。 |

DeepSeek 每个逻辑轮次只上报一条记录，超过 500 个请求也不拆分。保留旧首段的 `-0` 后缀及基于会话和事件序号的请求 ID。同一设备重放已完整入库的旧轮次时，首段键命中后整轮跳过，已有分段保持原状。若旧分段仅部分入库，重放无法自动补齐或去重，详见 [DeepSeek 同步说明](../packages/harness-deepseek/README.md)。

### 2.4 摄取边界与兼容性

- `POST /api/v1/ingest/turns`、`POST /api/v1/ingest/turns/batch`、`/api/v1/ws/ingest` 的 `turns` 消息共用 VineJS 规则和 `TelemetryIngestService`。在计算 Request 的 `occurredAt` 前逐字段校验。合法的非负安全整数可超过 int32。单个观测的物理上限为 366 天（`31_622_400_000 ms`），不限制 Turn 的自然跨度。
- 负数、小数、非有限数、超出安全范围或物理上限等异常时长分别降级。Turn 记为 `0 / unknown`，Request 记为 `0`，异常 TTFT 记为 `null`。同一轮只发一条 `telemetry.timing_degraded` 警告，记录设备、Turn、宿主及各异常计数。正常字段、Token、计费、计数、批次事务和幂等键均保留。
- `sequence` 仍是 int32，取值 `0..2147483647`。`httpStatus` 限定在 `100..599`，请求计数由服务端根据有大小限制的报文计算，用户和组织 ID 来自认证上下文。无效序号、Token 或身份仍按原规则拒绝。
- 先执行迁移 `1768620780000_widen_telemetry_timing`，再部署 API 和所有重算 Worker，最后启用新采集端。三个时长列改为 `BIGINT`，`telemetry_turns.duration_source` 为可空 `varchar(16)`，历史行保持 `NULL`。不重算历史工作时长。PostgreSQL 的列扩宽可能锁表并物理重写表，须预留维护窗口和磁盘空间。降级前须检查是否已有超出 int32 的值。Lucid 明确排除了两张明细表，生成的模型文件不包含这些列。

---

## 3. 查询契约与存储驱动规则

### 3.1 存储无关契约（`@toktaken/shared`）

代码位置：`packages/shared/src/telemetry/query.ts`

- `TelemetrySummaryQuery.maxTurnDurationMs?: number`：可选的单 Turn 时长封顶阈值（毫秒）。业务层按场景传入，具体 SQL 表达式由存储驱动负责翻译，严禁向 Service 层泄漏数据库方言。
- `TelemetrySummaryMetrics.outputTokensPerSec?: number | null` / `TelemetryBreakdownItem.outputTokensPerSec?: number | null`：有效耗时请求的加权输出速度（`outputTokens / s`），排除 `duration_ms <= 0` 或 `output_tokens <= 0` 的请求。
- `TelemetryBreakdownItem.totalDurationMs?: number`：分组内所有可靠请求耗时之和（`SUM(duration_ms) FILTER (WHERE duration_ms > 0)`），跨 `(harness, model)` 二维组合天然可加、无多模型重复计费问题，用于散点图「累计耗时」维度。
- `TelemetryBreakdownQuery.includeTurnDuration?: boolean` 与 `maxTurnDurationMs?: number`：可选启用单维度或二维组合（含 `secondaryDimension`）的可靠轮均耗时（`TelemetryBreakdownItem.avgTurnDurationMs`），由存储驱动过滤 `t.duration_ms > 0` 并执行单轮封顶。
- `TelemetrySummaryMetrics.activeTurnDurationUserCount?: number`：查询窗口内拥有至少一条 `duration_ms > 0` Turn 的去重用户数。
- `OrganizationOverviewTodayMetrics.activeTurnDurationMemberCount: number`：组织今日有效时长计入成员数。

### 3.2 PostgreSQL 驱动实现

代码位置：`apps/api/app/telemetry/drivers/postgres/postgres_telemetry_store.ts`

在 `querySummary` 与 `queryBreakdown` 中：
- 所有耗时统计与输出速度均排除 `duration_ms <= 0`：
  - `total_duration_ms`：`COALESCE(SUM(duration_ms) FILTER (WHERE duration_ms > 0), 0)`
  - `avg_latency_ms`：`AVG(duration_ms) FILTER (WHERE duration_ms > 0)`
  - `avg_ttft_ms`：`AVG(ttft_ms) FILTER (WHERE ttft_ms > 0)`
  - `output_tokens_per_sec`：`SUM(output_tokens) FILTER (WHERE duration_ms > 0 AND output_tokens > 0) * 1000.0 / SUM(duration_ms) FILTER (WHERE duration_ms > 0 AND output_tokens > 0)`（分母为 0 返回 `NULL`）
  - `avg_turn_duration_ms`：`AVG(<turnDurationExpr>) FILTER (WHERE t.duration_ms > 0)`
  - `total_turn_duration_ms`：`COALESCE(SUM(<turnDurationExpr>) FILTER (WHERE t.duration_ms > 0), 0)`
  - `active_turn_duration_user_count`：`COUNT(DISTINCT t.owner_user_id) FILTER (WHERE t.duration_ms > 0)`
- 指定正值 `maxTurnDurationMs` 时统一使用 `CASE WHEN t.duration_source IN ('native', 'derived') THEN t.duration_ms ELSE LEAST(t.duration_ms, ?) END`。不指定时保留原始值。摘要、趋势、分组、明细混读与重算使用同一表达式。按轮结束时间归桶，即使该桶没有请求也保留开启时长统计的时间点。
- 当 `queryBreakdown` 传入 `includeTurnDuration: true` 时：单维度 `harness` 直接按 `telemetry_turns.harness` 分组求均值；其余单维度（`model`、`reasoningEffort` 等）及二维组合（如 `harness × model`）通过 `telemetry_requests` 去重 Turn 键与 `telemetry_turns` 关联后按单键或组合键求可靠轮均耗时。

### 3.3 未来 Apache Doris 驱动对齐要求

代码位置：`apps/api/app/telemetry/drivers/doris/doris_telemetry_store.ts`

实现 Doris `querySummary` 与 `queryBreakdown` 时必须保持与 PostgreSQL 完全一致的聚合语义：
1. 对 `avg_latency_ms`、`avg_ttft_ms`、`output_tokens_per_sec`、`avg_turn_duration_ms`、`total_turn_duration_ms` 与 `active_turn_duration_user_count` 过滤 `duration_ms > 0`（TTFT 单独过滤 `ttft_ms > 0`）。
2. 当传入 `maxTurnDurationMs > 0` 时，仅对旧数据和低置信度 Turn 应用封顶；当 `queryBreakdown` 启用 `includeTurnDuration` 时，同样排除 `duration_ms <= 0` 并应用封顶。

---

## 4. 组织总览「人均 Agent 运行时长」口径

代码位置：
- 后端：`apps/api/app/services/telemetry_analytics_service.ts`（`getOrganizationOverview`）
- 前端：`apps/web/app/components/features/console/OrganizationOverviewKpiGrid.vue`、`apps/web/app/lib/telemetry-format.ts`

1. **低置信度单 Turn 30 分钟封顶**：组织总览查询今日与昨日同期摘要时统一传入 `maxTurnDurationMs = 30 * 60 * 1000`（`MAX_OVERVIEW_TURN_DURATION_MS`），用于防御休眠、锁屏、审批等待导致的长尾离群值，同时对历史已入库的偏大脏数据兜底。
2. **多会话并发允许超过 24 小时**：封顶施加在**单个低置信度 Turn** 上，而非每人每日总时长；成员并行运行多个会话或子代理时，累计人均时长可以合法超过 24 小时（`86,400 s`），前端格式化按毫秒、秒、分钟、小时与天自动进位展示（如 `1d 4h`、`18h 15m`）。
3. **人均计算公式**：
   - 当 `activeTurnDurationMemberCount > 0`：`Math.round(totalTurnDurationMs / activeTurnDurationMemberCount)`。
   - 当 `activeTurnDurationMemberCount === 0`：返回 `null`（不返回 `0`），界面显示 `—`，Tooltip 提示“今日暂无有效运行时长记录”。
   - 昨日同期基数使用相同口径（`yesterdayTurnDurationMemberCount > 0`），任一侧为 `null` 时环比返回 `null`。
4. **Tooltip 展示**：存在有效记录时，Tooltip 同时展示总时长与有效计入人数（`activeTurnDurationMemberCount`）；若当日活跃人数大于有效计入人数，补充展示活跃人数（`activeMemberCount`）以便解释口径差异。
