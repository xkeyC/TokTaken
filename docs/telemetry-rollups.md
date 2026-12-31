# TokTaken 遥测预聚合、摄取时 Nano-USD 计费与历史补报重算架构规范

本文定义 TokTaken 遥测分析平面（`TelemetryStoreContract`）关于 **摄取时 Nano-USD 金额固化**、**`1h` / `1d` 双事实簇预聚合（Rollup）**、**历史补报用户级脏桶重算（Dirty-Bucket Recomputation）**、**多分辨率时区查询路由（Multi-Resolution Rollup Routing）** 以及 **PostgreSQL -> Apache Doris 演进兼容** 的权威技术规范。

---

## 1. 设计目标与架构红线

### 1.1 设计背景

1. **摄取时固化金额（Ingest-Time Cost Materialization）**：
   - 在请求到达 `TelemetryIngestService` 时，立即通过 `ModelPricingService` 计算每条请求与整轮 Turn 的预估花费与缓存节省金额，并以 **`BIGINT` Nano-USD（`1 USD = 1_000_000_000` 纳美金）** 落库。
   - 预聚合表不再展开或存储 `cache_write_by_ttl` JSON/MAP，彻底消除分析查询中的 `LATERAL jsonb_each_text` 二次扫描以及为了算钱而发起的伴生 `× model` 二维交叉查询。
   - 明细表（`telemetry_requests`、`telemetry_turns`）仍完整保留 `cache_write_by_ttl` 以支持单轮详情（`queryRecentTurns`）与低频运维价格回溯重算（`node ace telemetry:reprice`）。
2. **高频实时流与持久分析面解耦**：
   - 近 30 分钟看板使用独立的内存请求流。只有进程冷启动会按 `occurred_at` 读取最近的请求明细预热。
   - 持久分析面无需维护高写放大的 `1m` 预聚合表，预聚合层级收敛为 **`1h`（UTC 整点小时）** 与 **`1d`（UTC 零点自然日）** 两级。
3. **支持历史数据补报与用户级精确重算**：
   - 当用户通过 `toktaken sync <harness> --since ...` 补报历史会话、离线 Spool 延迟冲刷、多上游单侧回填、或调用 `deleteByDevice` 删除设备时，系统必须以 **`(owner_user_id, hour_bucket)`** 为最小粒度做**幂等整桶覆盖重算**，而非脆弱的 `+ delta` 增量累加。

### 1.2 四条架构红线

1. **零方言泄漏**：预聚合表、脏桶标记、重算 Worker SQL 与查询路由全部封装在 `apps/api/app/telemetry/drivers/{postgres,doris}/` 内部，不得泄漏至 Controller 或领域 Service。
2. **严禁以 `organization_id` 作为预聚合主键**：所有预聚合表一律以 **`(bucket_start, owner_user_id, ...)`** 为核心键。组织视图通过控制面解析当前成员 `ownerUserIds` 列表查询——单用户补报重算一次，个人看板、所属组织看板、公开排行榜同时自动生效，且满足 Apache Doris 零跨库 `JOIN` 要求。
3. **精确整数金额（Nano-USD `BIGINT`）**：
   - 统一换算常数：`NANO_USD_PER_USD = 1_000_000_000`（`10^9`）。
   - 即使对于 `$0.005 / 1M tokens` 的极低单价（单 Token 等于 `5` Nano-USD），单条请求也**零浮点舍入误差**；`BIGINT` 上限约 `9.22 × 10^9 USD`（92 亿美金），支持 PG / Doris 原生高速整数 `SUM`。
   - 对外返回 API DTO 时统一在边界转换为四位小数美金（`Math.round((nanoUsd / 1e9) * 10_000) / 10_000`）。
4. **严格遵守运行时长可靠性与封顶语义**：完全对齐 [`docs/telemetry-duration.md`](telemetry-duration.md)——`duration_ms = 0` 不计入任何耗时分子与均值分母；旧客户端和低置信度 Turn 的 30 分钟封顶（`1,800,000 ms`）在预聚合层以可加列预先物化。

---

## 2. 双事实簇两级预聚合模型（`1h` + `1d`）

由于一个逻辑 Turn 包含 `1..N` 条 Request（可能跨多个模型、包含 `main` + `subagent` + `compact` 多种请求类型），若仅用一张请求级预聚合表存储 `turn_count`，在跨模型或跨时间桶 `SUM` 时会导致 Turn 重复计数。因此预聚合严格拆分为**职责正交的双事实簇**（外加 PG 阶段一张轻量模型轮次桥接表）：

### 2.1 簇 A：轮次级预聚合表 `telemetry_turn_rollup_1h` & `telemetry_turn_rollup_1d`

承包**所有不带请求级过滤（`model` / `provider` / `requestType` / `reasoningEffort`）**的总览 KPI、多周期趋势图、365 天活跃热力图、成员/设备/Harness/项目排行与运行时长统计。每个 Turn 仅有唯一 `occurred_at = ended_at`，跨任意时间桶 **100% 精确可加**。

- **唯一键 / Doris `UNIQUE KEY (Merge-on-Write)`**：
  `(owner_user_id, bucket_start, device_id, has_project, project_id_norm, harness, status)`
  - 归一化约定：`project_id_norm` 是非空 UUID。未归类使用 `(false, 全零 UUID)`，合法全零项目使用 `(true, 全零 UUID)`。活跃项目数按 Turn 结束时间对非空项目去重，小时、天和明细混读时也保留这一区别。
- **可加度量列（均为 `BIGINT NOT NULL`）**：
  - 计数：`turn_count`、`request_count`、`error_request_count`
  - Token：`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`reasoning_tokens`、`total_tokens`
  - 金额：`cost_nano_usd`、`cache_savings_nano_usd`
  - 运行时长三元组（仅统计 `duration_ms > 0`）：
    - `valid_turn_duration_count`
    - `raw_turn_duration_sum_ms`
    - `capped_30m_turn_duration_sum_ms`（`SUM(CASE WHEN duration_source IN ('native', 'derived') THEN duration_ms ELSE LEAST(duration_ms, 1800000) END) FILTER (WHERE duration_ms > 0)`）

**兼容与重算**。保留原有三列。未指定上限时读取原始和。个人、组织、公开页和趋势查询指定 30 分钟上限时读取选择性封顶和。`native`、`derived` 的 40 分钟工作完整计入，`NULL`、`estimated` 或 `unknown` 的 40 分钟只计 30 分钟。自定义上限回退到明细，仍按来源判断。0 不计入有效轮数或有效成员数。

V2 清库后由客户端重新上报。先升级数据库、API 和所有 Worker，再允许带来源的新客户端写入，避免旧 Worker 将可信时长截短。若部署期间发生混用，对受影响用户和时段运行 `telemetry:rollup-backfill`。不得修改历史明细。重算和脏桶混读时，两种轮次表（含模型桥接表）都须在单轮去重后按来源选择上限。日桶直接上卷小时桶，不能再给合计值封顶。Doris 同样需要可空 `duration_source` 和三列 `BIGINT` 时长。

跨日长轮次的请求按各自完成时间归桶，Turn 按 `ended_at` 归桶。开启时长统计时，保留只有 Turn 完成的桶，请求数和 Token 均为 0。按模型等请求维度统计轮次时，匹配该 Turn 下的请求，不以请求是否也落在查询窗口内作为计时条件。

### 2.2 簇 B：请求级预聚合表 `telemetry_request_rollup_1h` & `telemetry_request_rollup_1d`

承包**所有涉及 `model`、`provider`、`requestType`、`reasoningEffort`、单请求延迟（`avgLatencyMs`）、首字延迟（`avgTtftMs`）及生成速度（`outputTokensPerSec`）**的细分查询、模型排行榜与堆叠面积图。

- **唯一键 / Doris `UNIQUE KEY (Merge-on-Write)`**（刻意剔除 `project_id` 以消除高基数维度笛卡尔积膨胀）：
  `(owner_user_id, bucket_start, device_id, harness, provider_norm, model, request_type, reasoning_effort_norm, status)`
  - 归一化约定：`provider_norm = COALESCE(NULLIF(BTRIM(provider), ''), 'unknown')`，`reasoning_effort_norm = COALESCE(NULLIF(BTRIM(reasoning_effort), ''), 'none')`。
- **可加度量列（均为 `BIGINT NOT NULL`）**：
  - 计数：`request_count`、`error_count`（`status <> 'ok'`）、`turn_count`（桶内去重 Turn 数）
  - Token：`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`reasoning_tokens`、`total_tokens`
  - 金额：`cost_nano_usd`、`cache_savings_nano_usd`
  - 延迟与加权吞吐充分统计量（严禁直接存不可加的 `AVG`）：
    - `valid_duration_count`、`valid_duration_sum_ms`（`duration_ms > 0`）
    - `valid_ttft_count`、`valid_ttft_sum_ms`（`ttft_ms > 0`）
    - `speed_output_tokens_sum`、`speed_duration_sum_ms`（`duration_ms > 0 AND output_tokens > 0`，查询时由 `speed_output_tokens_sum * 1000.0 / NULLIF(speed_duration_sum_ms, 0)` 精确还原加权 `outputTokensPerSec`）
  - Doris 扩展列：`turn_bitmap BITMAP`（`BITMAP_UNION(to_bitmap(xxhash_64(device_id, session_id, turn_id)))`）

### 2.3 轻量请求维度轮次桥接表（PostgreSQL 阶段）：`telemetry_turn_model_rollup_1h` & `telemetry_turn_model_rollup_1d`

专门服务 `PersonalModelsTools`、个人/组织分析看板、公开榜与组织榜按请求级维度（`model`、`reasoningEffort`、`requestType`、`provider` 及其二维交叉组合）查看**精确去重 `turnCount`** 及**可靠轮均耗时（`includeTurnDuration: true`）**的场景（避免同一 Turn 内多次调用相同模型但使用不同 `reasoning_effort` / `request_type` 时在跨子维度 `SUM` 时发生 Turn 重复计数）：

- **唯一键**：`(owner_user_id, bucket_start, dim_kind, harness, dim_key, secondary_key)`
  - `dim_kind` 枚举取值：
    - `'model'`：`dim_key = model`，`secondary_key = ''`（覆盖 `model`、`harness × model`、`model × harness`、`ownerUserId × model`）
    - `'effort'`：`dim_key = reasoning_effort_norm`，`secondary_key = ''`（覆盖 `reasoningEffort`、`harness × reasoningEffort`）
    - `'effort_model'`：`dim_key = reasoning_effort_norm`，`secondary_key = model`（覆盖 `reasoningEffort × model` 及带模型过滤的 `reasoningEffort`）
    - `'request_type'`：`dim_key = request_type`，`secondary_key = ''`（覆盖 `requestType`）
    - `'provider'`：`dim_key = provider_norm`，`secondary_key = ''`（覆盖 `provider`）
- **可加度量列**：`turn_count`、`valid_turn_duration_count`、`raw_turn_duration_sum_ms`、`capped_30m_turn_duration_sum_ms`
- **构建口径**：统一锚定在每个 Turn 唯一的 `t.occurred_at`（`ended_at`）整点小时桶上，关联该 Turn 下属 `telemetry_requests` 后按各 `dim_kind` 对 `(device_id, session_id, turn_id)` 严格去重聚合。由于单条 Turn 仅拥有唯一的 `(owner_user_id, t.occurred_at, t.harness)`，跨任意小时/天/Harness 汇总均 **100% 精确可加、零跨桶重复计数**，因此 `telemetry_turn_model_rollup_1d` 也可直接由 `1h` 表二次上卷生成。迁移至 Doris 后可由 `BITMAP` 原生替代。

---

## 3. 历史补报与用户级脏桶重算引擎

### 3.1 状态控制表

1. **`telemetry_dirty_buckets`（用户级小时脏桶队列）**
   - 主键：`(owner_user_id, bucket_start)`（`bucket_start` 固定为 UTC 整点小时 `TIMESTAMPTZ`）
   - 字段：
     - `first_dirty_at TIMESTAMPTZ NOT NULL`
     - `last_dirty_at TIMESTAMPTZ NOT NULL`
     - `revision BIGINT NOT NULL DEFAULT 1`
   - 索引：`(last_dirty_at, bucket_start)` 用于冷热双通道扫描。
2. **`telemetry_user_watermarks`（用户预聚合版本水位）**
   - 主键：`owner_user_id INTEGER PRIMARY KEY`
   - 字段：`rollup_revision BIGINT NOT NULL DEFAULT 1`、`updated_at TIMESTAMPTZ NOT NULL`
   - 用途：每次用户写入新明细或完成预聚合重算时自增 `rollup_revision`，供未来应用层短缓存做毫秒级版本化失效。

### 3.2 写入、批量摄取与脏桶登记规则

1. **支持单条与批量摄取**：
   - V2 的两张明细表不按时间分区，时间漂移不影响去重。Turn 唯一键为 `(device_id, session_id, turn_id)`，请求唯一键为 `(device_id, request_id)`。会话、轮次、父轮次、请求和项目的 wire ID 都用 UUID 保存原始 16 字节。归属只记录设备和用户，组织按当前成员查询。
   - 单条和批量共用同一事务写入路径。按设备加事务锁后跳过已存在的 Turn，再以请求唯一键插入并取回实际新增的请求。仅用新增请求计算 Turn 的计数、用量和费用。无新增请求时返回重复回执，不创建空 Turn。
   - 目录独立存储提示与备注，在个人报表完成分组、排序和分页后批量读取。修改目录不会写入明细、预聚合、脏桶或数值水位。
   - **仅针对真正新插入成功的行**（`duplicate === false`），提取其涉及的 `(owner_user_id, floor_to_utc_hour(occurred_at))` 集合（同时覆盖 Turn 的 `occurred_at` 与其下属 Requests 的 `occurred_at`，防止跨整点长 Turn 漏标前一小时请求桶），批量 `UPSERT` 到 `telemetry_dirty_buckets`：
     ```sql
     INSERT INTO telemetry_dirty_buckets (owner_user_id, bucket_start, first_dirty_at, last_dirty_at, revision)
     VALUES ...
     ON CONFLICT (owner_user_id, bucket_start)
     DO UPDATE SET
       last_dirty_at = EXCLUDED.last_dirty_at,
       revision = telemetry_dirty_buckets.revision + 1
     ```
   - 重复重传的批次（新增行数为 `0`）**零脏桶写入、零重算开销**。
2. **`deleteByDevice(deviceId)` 联动清理与重算**：
   - 在删除某台设备的 `telemetry_requests` 与 `telemetry_turns` 同事务中，先查询被删数据命中的 `DISTINCT (owner_user_id, hour_bucket)` 列表并登记至 `telemetry_dirty_buckets`（同时直接清理预聚合表中 `device_id = ?` 的残留行并标脏对应日期桶以刷新 `turn_model_rollup`），确保删设备后所有聚合看板与排行榜立即归零或扣减。

### 3.3 冷热双通道重算 Worker 与幂等整桶覆盖

- **运行形态**：
  - 通过 `TELEMETRY_ROLLUP_WORKER_MODE` 显式选 `disabled`、`embedded` 或 `external`。测试和生产默认关闭，开发默认内嵌。旧 `TELEMETRY_EMBEDDED_ROLLUP_WORKER` 只在新 mode 未设置时作为兼容项。
  - `embedded` 只适合单 API 实例。横向扩展时将 API 设为 `external`，并仅运行一个独立进程 `node ace.js telemetry:rollup-worker`。连续 worker 命令在 mode 不是 `external` 时会退出；`--once` 仍可用于人工排空。
  - **并发安全**：每个用户的重算事务使用 `pg_try_advisory_xact_lock`。该锁用于部署重叠期间的恢复保护，不能代替生产上只配置一个常驻 worker。
- **冷热分流与防抖合并**：
  - **热桶（`bucket_start >= now - 2h`）**：无静默等待，每 5 秒立即消费。
  - **历史回填冷桶（`bucket_start < now - 2h`）**：要求 `last_dirty_at <= now - 5s`（静默防抖 5 秒），使 `toktaken sync` 连续上传几千条历史 Turn 时自动合并为一次区间扫描。
- **单用户区间整桶重算步骤（单事务原子替换）**：
  1. 锁定同一 `owner_user_id` 的一批脏小时桶（可按同一 UTC 自然日或连续小时段 `[rangeFrom, rangeTo)` 分组），记录每桶快照 `target_revision`；
  2. `DELETE` 该 `owner_user_id` 在命中脏小时桶上的 `1h` 三张预聚合表旧行；
  3. 仅扫描明细表中 `WHERE owner_user_id = $uid AND occurred_at >= $rangeFrom AND occurred_at < $rangeTo`（命中复合索引 `telemetry_*_owner_occurred_idx`），重新聚合 `INSERT` 写入 `1h` 表；
  4. 对受影响的 UTC 自然日 `[dayStart, dayStart + 1d)`，直接从 `telemetry_turn_rollup_1h`、`telemetry_request_rollup_1h` 与 `telemetry_turn_model_rollup_1h` **二次上卷（Rollup-from-Rollup）** 覆盖写入对应的 `1d` 表（`telemetry_turn_model_rollup_1h` 锚定在唯一的 `t.occurred_at` 上，跨小时上卷到日级别同样零重复记数）；
  5. **乐观并发校验删除脏桶**：仅删除 `revision <= target_revision` 的脏桶行；若重算期间又有新补报写入使 `revision` 增长，脏桶自动保留至下一轮继续重算，绝不丢数；
  6. 更新 `telemetry_user_watermarks`。

---

## 4. 透明多分辨率查询路由与 Dirty-Aware 混合读

在 PostgreSQL（及未来 Doris）驱动内部提供 `RollupQueryRouter`，对 `TelemetryStoreContract` 调用方完全透明：

### 4.1 降级回退明细表的条件（100% 兼容兜底）

遇到以下任一情况自动走明细表原查询路径：
- `queryRecentTurns`（带 `ORDER BY occurred_at DESC, turn_id DESC LIMIT N`，再按设备、会话与轮次批量查模型）；
- `queryTimeSeries` 请求 `1m` / `5m` / `15m` 细粒度分桶，或 `tzOffsetMinutes % 60 !== 0`（非整点时区，如 `UTC+5:30`）；
- `filters` 包含 `sessionIds` 或 `projectIds`，或按 `projectId` 分组。请求汇总没有项目列，这些查询回退明细。
- 传入了非标准（既不是未传也不是 `1,800,000 ms`）的自定义 `maxTurnDurationMs`；
- 目标 `ownerUserIds` 在查询窗口内的未消化脏小时桶数量超过阈值（如 `> 72` 个小时桶正在大规模回填中）。

### 4.2 多分辨率区间切分（Multi-Resolution Time Stitching）

对于任意查询区间 `[from, to)`：
1. **时序分桶查询（`queryTimeSeries`）**：
   - `bucket = '1h' | '6h'`：读取 `1h` 预聚合表（`6h` 由 6 个 `1h` 桶按 `tzOffsetMinutes` 对齐汇总）；
   - `bucket = '1d'` 且 `tzOffsetMinutes === 0`：中间完整 UTC 自然日读取 `1d` 预聚合表，首尾不满一整天的边界小时读取 `1h` 预聚合表；
   - `bucket = '1d'` 且 `tzOffsetMinutes !== 0`（整点时区，如 `UTC+8` 的 365 天热力图与日趋势图）：直接读取 `1h` 预聚合表并按偏移后的本地自然日分桶（24 个 UTC `1h` 桶精确拼出 1 个本地自然日，单用户 365 天仅数千行，毫秒级返回）。
2. **区间汇总与分组排行（`querySummary` / `queryBreakdown` / `queryFilterValues`）**：
   - 将 `[from, to)` 切分为：`前导零头 UTC 小时（1h 表）` + `中间完整 UTC 自然日（1d 表）` + `尾部零头 UTC 小时（1h 表）`。
   - **Dirty-Aware 混合读（写后即读强一致）**：
     - 查询前先读取目标作用域在 `[from, to)` 内的 `telemetry_dirty_buckets`（以及尚未封口到整点的首尾残余分钟区间）；
     - 若某个 UTC 日包含脏小时桶，则将该 UTC 日从 `1d` 区间拆回 `24` 个 `1h` 小时桶：其中**干净小时桶继续读 `1h` 预聚合表，脏小时桶（及首尾非整点残余区间）直接 `UNION ALL` 读取明细表**！
     - 效果：**用户无论是实时写代码还是刚跑完 `toktaken sync` 补报，刷新网页立刻 100% 看到最新准确数字，无需等待后台 Worker 周期！**

### 4.3 双簇表选表策略

- **优先走 `telemetry_turn_rollup_{1h,1d}`**（行数最少、速度最快、`turnCount` 100% 精确）：
  - `querySummary` 的轮次数、轮次运行时长和活跃项目数。Token、费用和请求数取自请求簇，按各自发生时间入桶。
  - `queryTimeSeries` 无请求级过滤且 `groupBy` 仅含 `ownerUserId | deviceId | harness`；
  - `queryBreakdown` 无请求级过滤且主/次维度属于 `ownerUserId | deviceId | harness`（例如组织成员排行、个人设备排行、Harness 排行）。
- **走 `telemetry_request_rollup_{1h,1d}`（按需联查 `telemetry_turn_model_rollup_{1h,1d}`）**：
  - 含有 `models` / `providers` / `requestTypes` / `reasoningEfforts` 过滤条件，或按这些维度做 `groupBy` / `dimension` / `secondaryDimension` 的查询，以及需要请求级 `avgLatencyMs` / `avgTtftMs` / `outputTokensPerSec` 的查询。

---

## 5. 伴生计费查询瘦身效果

由于 `TelemetrySummaryMetrics`、`TelemetryTimeSeriesPoint`、`TelemetryBreakdownItem` 现在直接由存储驱动从 `SUM(cost_nano_usd)` 和 `SUM(cache_savings_nano_usd)` 返回精确的 `totalCostUsd` 与 `cacheSavingsUsd`，上层服务原本仅为了算钱而发起的冗余查询被彻底移除：

| 服务场景 | 旧架构查询数 | 新架构查询数 | 移除的冗余查询 |
| --- | --- | --- | --- |
| 365 天活跃热力图（个人 / 组织） | 2 条（含 `365d × model` 大查询） | **1 条** | 移除 `dailyByModelSeries` |
| 个人 / 组织总览（今日 vs 昨日同期 + 7d 趋势） | 6～8 条 | **3～4 条** | 移除 `todayModels`、`yesterdayModels`、`todayMemberModelBreakdowns`、`7d × model` |
| 总览多周期趋势图（`OverviewTrend`） | 4 条 | **2 条** | 移除当期与上期的 `groupBy: ['model']` 伴生查询 |
| 总览排行榜（设备 / 成员 / Harness / 模型） | 6 条 | **3 条** | 移除 `(device, model)`、`(member, model)`、`(harness, model)` 二维计费查询 |
| 组织排行榜 Harness 堆叠面积图 | 额外查 `(harness, model)` 时序 | **直出金额** | 移除 `harnessModelTimeSeriesRows` |

---

## 6. 运维 CLI 命令体系

1. `node ace telemetry:rollup-status`：输出不含 owner ID 的队列总量、最老 UTC 桶时间、最早入队时间与等待秒数、当前 driver 和 worker mode。它只聚合 `telemetry_dirty_buckets`，不会重扫 turn/request 事实表。按分钟级频率调用，避免把聚合查询当成高频 liveness probe。
2. `node ace telemetry:rollup-worker [--once] [--batch-size=50]`：运行脏桶 worker。独立常驻进程需 `TELEMETRY_ROLLUP_WORKER_MODE=external`。worker 输出 `event=started`、`event=drained`、每分钟 `event=heartbeat` 和错误日志。可通过 `processedBuckets` / `processedUsers` 观察消费进度。
3. `node ace telemetry:rollup-backfill [--user-id=<id>] [--from=<iso>] [--to=<iso>]`：将存量历史明细按用户与时间段批量构建/重建 `1h` 与 `1d` 预聚合表。
4. `node ace telemetry:reprice [--model=<prefix>] [--from=<iso>] [--to=<iso>]`：当模型单价表调整或新增模型定价后，按明细表重新计算指定范围的 `cost_nano_usd` / `cache_savings_nano_usd` 并自动登记脏桶触发预聚合刷新。

### 6.1 观测和告警

- 队列指标为 user-hour dirty row 总数、最老 `bucket_start` 和最早 `first_dirty_at`。按后者计算等待时长，避免历史回填触发误报。查询只访问 dirty queue，不包含用户 ID、项目名、模型名或事实表数据。
- 在 external 模式下对 `telemetry:rollup-worker` 日志设置 `event=heartbeat` 超过 2 分钟未出现告警。对于持续增长的 backlog 或最早入队任务等待时间超过 10 分钟告警。冷桶有 5 秒静默防抖，告警窗口应大于此值。
- 搜索 `event=telemetry_rollup_hybrid_fallback`。它表示查询窗口超过 72 个不同 dirty UTC 小时，路由已安全回退到事实表。建议出现即告警，并同时观察 status 命令中的队列量和最老桶。
- `event=drained` 的 bucket/user 数用于消费速率和无进展告警。worker heartbeat 仍会每分钟报告空闲状态，因此可区分空队列和进程失联。
- `/health` 保持服务依赖探活用途，不暴露租户数据或做事实表扫描。不要用每次 HTTP health probe 替代分钟级 status 采样。

### 6.2 大表迁移发布与回退

API 镜像仍默认先运行迁移再启动 HTTP 服务，现有发布流程不变。未来涉及大表的迁移应在独立的 one-off job 中演练和执行，API 进程可用 `RUN_MIGRATIONS_ON_START=false` 跳过重复迁移。先在代表性合成数据上记录 `EXPLAIN (ANALYZE, BUFFERS)` 和迁移耗时，再运行迁移 job，确认兼容后发布 API 和 worker。禁止改写已应用迁移或在未演练的情况下对有数据表自动执行破坏性 `down`。完整步骤见 [`deploy/README.md`](../deploy/README.md)。

---

## 7. Apache Doris 演进映射对照表

| 能力项 | PostgreSQL 驱动实现（当前） | Apache Doris 驱动实现（演进目标） |
| --- | --- | --- |
| 明细表去重模型 | Turn 按设备、会话、轮次唯一，请求按设备、请求唯一 | 须保持同样的逻辑键，时间不参与去重。Doris 驱动暂未实现 |
| 分区与数据局部性 | 不分区。两张明细表都有用户与时间、设备与时间、用户加项目与时间三个索引。请求表另有按时间预热和按设备、会话、轮次查模型的索引 | `PARTITION BY RANGE(occurred_date)`（动态分区，支持历史分区）+ `DISTRIBUTED BY HASH(owner_user_id) BUCKETS AUTO`（单用户重算 100% 本地 Tablet 完成，零跨节点 Shuffle） |
| 预聚合表模型 | `telemetry_{turn,request}_rollup_{1h,1d}` 普通表 + `UNIQUE` 索引 + 事务内 `DELETE + INSERT` | `UNIQUE KEY (bucket_start, owner_user_id, ...)` **Merge-on-Write 表**（单用户历史补报仅重刷该用户受影响桶，避免分区级 Async MV 把全站所有用户历史重算一遍） |
| 跨模型/跨桶 Turn 精确去重 | `turn_rollup` + `turn_model_rollup` 桥接表 | `request_rollup` 内置 `turn_bitmap BITMAP` 列（`BITMAP_UNION_COUNT` 任意维度精确去重） |
| 批量写入通道 | `ingestTurnBatch` 多行 `INSERT` | `ingestTurnBatch` -> **HTTP Stream Load**（NDJSON 微批导入） |
| 金额字段 | `cost_nano_usd BIGINT`、`cache_savings_nano_usd BIGINT` | `cost_nano_usd BIGINT`、`cache_savings_nano_usd BIGINT`（完全一致） |

### V2 明细索引核验

在本机独立 PostgreSQL 17 数据库中生成 10 万条 Turn 和 30 万条请求，覆盖 100 个用户、400 台设备，每位用户 20 个项目，Turn 每 25 秒一条，每轮 3 个请求。执行 `ANALYZE` 后，用 `EXPLAIN (ANALYZE, BUFFERS)` 检查驱动的查询条件。下表记录预热后一次执行的结果，时间单位为毫秒，页数为执行阶段的 `shared hit`。实际延迟受缓存与负载影响。

| 查询 | 命中的索引列 | Turn 行数 / 页数 / 耗时 | 请求行数 / 页数 / 耗时 |
| --- | --- | --- | --- |
| 单用户 7 天计数、Token 和费用合计 | `owner_user_id, occurred_at` | 242 / 246 / 0.364 | 726 / 262 / 0.486 |
| 同一用户、单项目、同一时间范围 | `owner_user_id, project_id, occurred_at` | 12 / 15 / 0.366 | 36 / 16 / 0.037 |
| 删除设备前定位受影响的小时桶 | `device_id, occurred_at` | 250 / 254 / 0.402 | 750 / 270 / 0.874 |
| 按最近轮次查请求模型 | `device_id, session_id, turn_id` | — | 3 / 4 / 0.016 |
| 全站最近 35 分钟冷启动种子 | `occurred_at` 反向扫描 | — | 252 / 14 / 0.069 |

用户和设备同时过滤时，优化器也可能组合用户时间索引与设备前缀索引。独立的设备时间索引仍服务于删除前的按设备扫描。重定价用 `(device_id, request_id)` 做游标翻页，500 条一页，命中请求唯一索引。未保留以 `harness`、`model`、`request_type` 或 `reasoning_effort` 开头的明细索引。
