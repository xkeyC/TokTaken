# Telemetry V2 服务端接口

所有路径都保留 `/api/v1` 前缀。V2 由上报对象内的数字 `identityVersion: 2` 标识。成功的 JSON 响应统一包在 `data` 中。下文示例只使用合成 ID。

## 设备上报

使用 `Authorization: Bearer <deviceKey>` 或 `X-TokTaken-Device-Key`。HTTP 请求使用 JSON。建议 HTTP 请求和 WS 握手都加 `X-TokTaken-Identity-Version: 2`，方便服务端在读取请求体前判断版本，尤其是旧设备刚升级时。该头不能替代载荷内的版本号。

| 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- |
| `POST /api/v1/ingest/turns` | 一个 Turn | 新增 201，重复 200。`data` 为单条回执 |
| `POST /api/v1/ingest/turns/batch` | `{ "turns": [Turn, …] }`，1–200 条，每个 Turn 带版本号 | 有新增时 201，全重复时 200。`data` 为批量回执 |
| `POST /api/v1/ingest/realtime` | 一个实时 payload，1–100 条请求 | 204，无响应体 |
| `POST /api/v1/telemetry/project-labels` | `ProjectLabelsRequest`，1–200 条 | 200，`data` 为 `ProjectLabelsResponse` |
| `WS /api/v1/ws/ingest` | `realtime`、`turns` 或 `ping` 帧 | 见下文 |

Turn 的两条 HTTP 路径解压后限 8 MiB，实时和提示登记限 1 MiB，WS 单帧上限 2 MiB。只接受契约声明的字段。不要发送 `projectKey`、模式、原始名称、路径、额外的身份或归属字段。服务端按鉴权绑定设备和用户。

### Turn 和实时请求

最小 Turn 示例

```json
{
  "identityVersion": 2,
  "sessionId": "00112233445566778899aabbccddeeff",
  "turnId": "fedcba98765432100123456789abcdef",
  "projectId": "3e134aa70a2f26692776b5c7fb29a622",
  "harness": "codex",
  "endedAt": "2026-12-30T08:00:00Z",
  "durationMs": 700,
  "requests": [{
    "requestId": "80000000000000000000000000000001",
    "model": "gpt-5",
    "type": "main",
    "durationMs": 500,
    "usage": { "inputTokens": 120, "outputTokens": 30 }
  }]
}
```

`sessionId`、`turnId`、可选 `parentTurnId`、必填 `requests[].requestId` 和可选 `projectId` 均须匹配 `^[0-9a-f]{32}$`。`projectId` 也可为 null。请求 ID 由客户端一次生成。请求和 Turn 的 `tags` 使用 shared 的 `isAllowedTelemetryTag`，身份标签也须是 wire ID。其余统计字段沿用 `TelemetryTurnIngestInput` 和 `TelemetryRequestInput`，计时降级规则见[时长规范](telemetry-duration.md)。

实时 HTTP 请求体也是 WS 的 `payload`

```json
{
  "identityVersion": 2,
  "projectId": "3e134aa70a2f26692776b5c7fb29a622",
  "requests": [{
    "requestId": "80000000000000000000000000000001",
    "model": "gpt-5",
    "inputTokens": 120,
    "outputTokens": 15,
    "occurredAt": "2026-12-30T07:59:59Z"
  }]
}
```

- `{"type":"realtime","seq":1,"payload":…}` 有 `seq` 时返回 `{"type":"realtime_ack","seq":1,"acceptedRequests":1}`。`occurredAt` 可传 ISO 时间或 Unix 毫秒，省略则用接收时间。
- `{"type":"turns","seq":2,"turns":[…]}` 必须带数字 `seq`，返回 `{"type":"turns_ack","seq":2,"data":…}`。`{"type":"ping","ts":123}` 对应 `{"type":"pong","ts":123}`。
- 单条回执为 `{turnId,sessionId,deviceId,acceptedRequests,duplicate,driver}`。批量为 `{totalTurns,acceptedTurns,duplicateTurns,acceptedRequests,driver,results}`，`results` 按输入顺序排列单条回执。
- Turn 按设备、会话、轮次去重，请求按设备和请求 ID 去重。相同请求即使跨会话、轮次、重试路径或时间戳漂移也仅记一次。部分请求重复时，只把新请求计入新 Turn。一个 Turn 内重复的请求 ID 属于输入错误。已完结请求优先于实时脉冲。
- 以请求事件时间区分历史。完结请求使用请求开始时间加有效时长，缺少开始时间时用 Turn 结束时间。早于当前 UTC 分钟起点减 29 分钟的补报只进入持久存储，不触发实时推送。内存保留期仍为 35 分钟。

### 项目提示登记

```json
{
  "identityVersion": 2,
  "labels": [{
    "projectId": "3e134aa70a2f26692776b5c7fb29a622",
    "maskedLabel": "To****en",
    "labelRevision": 1798617600000
  }]
}
```

```json
{"data":{"labels":[{"projectId":"3e134aa70a2f26692776b5c7fb29a622","labelRevision":1798617600000}]}}
```

`maskedLabel` 必填，传 null 清空。非空值只按 `isMaskedLabel` 检查，最多 128 字节 UTF-8，禁止控制字符和换行。服务端不检查掩码形状，也不记录显示模式。`labelRevision` 为非负安全整数，建议取 `max(Date.now(), 上次版本 + 1)`。首次允许 0。相同 ID 在一个批次出现多次时取最高版本，同版本保留第一条。条件更新仅接受更高版本，返回值按输入顺序给出当前版本，包括被忽略的登记。设备看不到备注，不能修改或清空备注。

完结写入和提示登记分别维护项目与设备的归属。登记失败时客户端独立重试当前状态，继续上报用量。目录暂不可用时显示短码。删除设备会清理失去最后一台设备归属的条目，删除账户会级联删除目录。

## 本人项目目录

仅使用浏览器登录态，用户 ID 来自会话。项目目录和分析接口返回 `Cache-Control: private, no-store`。

### GET /api/v1/me/projects

查询参数 `page` 默认 1，范围 1–1000000。`pageSize` 默认 25，范围 1–100。`search` 最多 512 字符，按提示、备注或项目 ID 前 8 位做大小写不敏感的子串搜索，`%` 和 `_` 按字面匹配。按更新时间降序、项目 ID 升序分页。响应类型为 `PersonalProjectDirectoryResponse`。

```json
{"data":{"entries":[{"projectId":"3e134aa70a2f26692776b5c7fb29a622","alias":null,"aliasVersion":0,"maskedLabel":"To****en","displayName":"To****en","updatedAt":"2026-12-30T08:00:00.000Z"}],"page":1,"pageSize":25,"total":1}}
```

### GET /api/v1/me/projects/{projectId}

返回 `{"data":{"entry":…}}`，即单条 `PersonalProjectEntry`。不存在与不属于本人统一返回 404 `E_PROJECT_NOT_FOUND`。

### PATCH /api/v1/me/projects/{projectId}

请求类型为 `PatchPersonalProjectRequest`，示例为 `{"alias":"个人实验","aliasVersion":0}`。响应 `{"data":{"entry":…}}` 返回更新后的 `PersonalProjectEntry`。接受当前版本时 `aliasVersion` 加一。传 null 或全空白清空。`normalizeProjectAlias` 去除两端空白，最多 64 个扩展字素和 512 字节 UTF-8，禁止控制字符和换行。备注版本与设备登记版本互不影响。过期时保留用户输入，重新读取当前版本。

### 个人分析与实时看板

- `GET /api/v1/analytics/personal?projectId=<wireId>` 支持按项目筛选。`breakdowns.projects[]` 用 `key` 标识项目、`label` 展示名称，`recentTurns[]` 返回 `projectId` 和 `projectDisplayName`。未归类的分组键为 `unassigned`，明细 ID 为 null。目录搜索可用作项目选择器。存储层先分组、排序和截取结果，服务层一次批量补名。相同备注不会合并项目。
- `GET /api/v1/analytics/realtime/personal` 和 `WS /api/v1/ws/realtime` 的个人初始 `snapshot.data` 带 `projectNames: Record<string,string>`，只含窗口内项目的最终显示名。优先级为备注、提示、`项目 <前8位>`。未归类显示“未归类项目”，没有目录条目。
- 推荐订阅 `{"type":"subscribe","scope":"personal","mode":"delta","epoch":1}`，重订阅时递增 `epoch`。个人订阅省略模式时默认使用增量和 `epoch = 1`。后续 `delta.data.projectNames` 仅含新增或改变的名称。`projects.upsert` 行的名称位置留空。按 `projects.remove` 移除过期映射。用 shared 的 `applyRealtimeDelta` 恢复行标签，版本断档时重新订阅。详见[实时协议](telemetry-realtime-ws.md)。
- 单独修改窗口内的备注时，增量不带分钟桶、汇总或排行数值。示例为 `{"type":"delta","scope":"personal","epoch":1,"baseVersion":1,"version":2,"data":{"at":1798617600000,"projectNames":{"3e134aa70a2f26692776b5c7fb29a622":"个人实验"}}}`。
- 组织按当前成员汇总，只返回成员排行。公开与组织接口不提供项目 ID、名称映射、备注、提示、筛选项或分组。客户端须按用户和作用域隔离基线，退出或切换账户时清除个人映射。

## 错误和退避

HTTP 错误示例为 `{"error":{"code":"E_TELEMETRY_RATE_LIMITED","message":"Telemetry ingest rate limit exceeded.","retryable":true,"retryAfterMs":200}}`。WS 持久化返回 `{type:"turns_error",seq,code,message,retryable,retryAfterMs?}`，实时返回 `{type:"error",seq?,code,message,retryable,retryAfterMs?}`。错误只提供安全的字段位置或原因，不返回原始值。

| HTTP | 错误码 | 客户端处理 |
| --- | --- | --- |
| 401 | `E_INVALID_DEVICE_KEY` 或登录态鉴权错误 | 恢复对应凭证 |
| 404 | `E_PROJECT_NOT_FOUND` | 项目不存在和不属于当前用户的结果一致 |
| 409 | `E_PROJECT_ALIAS_CONFLICT` | 刷新版本并保留待编辑的备注 |
| 413 | `E_PAYLOAD_TOO_LARGE` | 减小请求，排查超大单条记录 |
| 422 | `E_VALIDATION_ERROR`、`E_INVALID_TELEMETRY_PAYLOAD` | 修正字段，禁止原样重试 |
| 426 | `E_CLIENT_UPGRADE_REQUIRED` | 停止该上游，不重试、不拆批，提示升级 |
| 429 | `E_TELEMETRY_RATE_LIMITED` | 等待后从断点续传，禁止拆批或丢弃 |
| 5xx | `E_INTERNAL_ERROR`、`E_TELEMETRY_INGEST_FAILED` 等 | 按 `retryable` 退避 |

旧协议在 WS 上以策略码 1008 和原因 `E_CLIENT_UPGRADE_REQUIRED` 关闭，握手阶段可能只有关闭帧。批次内任一 Turn 版本缺失或不为数字 2，整批零写入。服务端先鉴权，再检查协议头、可配置的 `CLI_MIN_SUPPORTED_VERSION` 和旧设备的拒绝记录。未带协议头且 10 秒内连续三次版本错误的设备，在该时间窗内直接被拒。大包缺少版本字段且无 Unicode 转义时可跳过 JSON 解析。即使携带 V2 头，也会在逐项校验前检查正文版本。

上报配额按进程、设备和通道计算，HTTP 和 WS 共享同一通道的令牌。每次上报消耗一个令牌。历史通道含单条和批量 Turn，可突发 12 次，每秒补 5 次。实时可突发 120 次，每秒补 60 次。提示登记可突发 20 次，每秒补 10 次。HTTP 429 同时返回以秒向上取整的 `Retry-After`。WS 错误带毫秒等待时间，`retryable: true`，连接保持打开。

## 发布说明

迁移 `1768620781000` 不可逆。停掉旧 API 和 Worker 后执行迁移，再用新进程启动以清空内存和缓存。只重建遥测明细、六张汇总、脏桶队列和水位，保留用户、登录绑定、组织、设备与定价。部署后由 V2 客户端重新同步。本次只调整 Doris 契约，未实现 Doris 存储。

共享包上报输入暂保留旧字段声明，供并行开发期间编译。旧字段不能出现在 HTTP 或 WS 请求中，服务端强制要求版本和请求 ID。
