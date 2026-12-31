# Telemetry V2 客户端采集器清单

下文的文件名相对于 `packages/harness-<包名>/src/`。S、T、P、R、K 表示摘要前的会话、Turn、父 Turn、请求和规范项目键。表中的冒号和连字符都是拼接内容。只有采集器、本机内存和受保护的扫描断点需要知道这些原值。

## 各采集器的请求身份

| 采集器 | 完结和历史的原始 S、R | 允许发脉冲的条件 | 不发脉冲的分支 |
|---|---|---|---|
| Claude Code | 主 JSONL 文件名去扩展名，子代理沿用主 S。R 为 `S:message.id` | 主文件或子代理文件中带有消息 ID 的助手用量。相同消息的流式快照只取最后一份 | 缺消息 ID 时完结用首行号，实时不以 UUID、行号或增量字节偏移替代。主文件中属于其他会话的记录跳过 |
| Codex | `session_meta.id` 或 `session_id`，缺失按 rollout 文件名推断。R 为 `S:response_id` | 未压缩日志中带显式 response_id 的 token_usage_record。增量读取保留会话元数据 | 无 response_id、仅有 token_count、压缩文件。前两类在历史中可能用 `基础T:line:行号`，后到的显式记录也可能取代 token_count |
| Antigravity | Hook 的 conversationId 对应历史目录名。R 为 `S:step:step_index` | 具有数字 step_index 和有效用量的 PLANNER_RESPONSE | 无会话、无索引或无用量的记录 |
| DeepSeek | 原始 header.id，R 为事件 seq 的十进制字符串 | 无实时入口 | 仅同步已结算的历史记录，原有 dsh 预摘要已经移除 |
| OpenClaw | 原生插件取 completedTurn、事件或上下文的 sessionId，历史取数据库 session_id 或 JSONL 文件头 ID。R 为 `S:外层消息条目ID` | agent_end 有真实 S，最后一条计费用量消息的外层 ID 等于 completedTurn.entryId，且这条请求本身有可对应的条目 ID | 只有内层提供商 ID、只有 sessionKey、缺少或不匹配终止条目、失败调用补录、汇总回调。手动 Hook 和历史共用存储解析器 |
| OpenCode | SQLite session.id 和消息行主键。R 为 `S:消息ID` | 插件的步骤事件有 sessionID 和 assistantMessageID，或助手更新提供同一会话与消息主键 | 缺任一 ID 或无用量。相同 R 用量未变时跳过，发生增长时保留最新快照 |
| Pi | 日志头会话 ID，缺失时历史可回退文件名。R 优先 `S:responseId` | message_end 同时具备 sessionManager 的直接会话 ID、助手 responseId 和有效用量 | 缺任一 ID、压缩条目。事件 ID、内层消息 ID、推断文件名和时钟不能证明与历史一致，只有历史可退到 `S:条目ID` 或 `S:line:行号` |

实时只处理能够确定 S 和 R 的记录。要求宿主的文件、会话管理器和事件指向同一会话，稳定消息 ID 可在持久化记录中复现。单个 Turn 内混入多个不同请求却共用同一 R 时，完结路径按顺序补后缀，实时快照只能合并同 R。跨 Turn 也复用相同 S 和 R 时，协议本身不能区分它们。

## Turn、父引用和时间来源

本次不调整时间推算。重新解析源文件可能改变事件时间，已入队载荷重试保持原时间。下列差异仍需在选择服务端的物理唯一键时考虑。

- **Claude Code**（`adapter.ts`、`transcript-parser.ts`）主前缀为 S，子代理为 `S:agent:agentId`。T 拼接锚点 UUID 或 `line:锚点行`，续段追加 `:cont:首个新请求行`。无消息 ID 的 R 为 `前缀:line:首行`。P 来自主 Turn 的工具结果，定向子代理 Hook 也可回退最近主 T。Turn 取段结束、末请求和最后非助手时间的最大值。流式追加或缺时间时的当前时钟可能改变结果。
- **Codex**（`adapter.ts`、`rollout-parser.ts`）T 为 `S:turn_id`，可沿用活动 Turn 或按行号建立锚点，续段追加 `:cont:首个新行`。P 优先子代理 Hook 的 `父S:turn_id`，否则为不同的 `S:root_turn_id`。父线程 ID 单列为会话标签。完成、中止事件、末观测、缺时间的当前时钟及后到的终止事件会影响时间。
- **Antigravity**（`adapter.ts`、`transcript-parser.ts`）基础 T 为 `S:t:锚点step_index`，续段追加 `:c:首个新planner索引`，仅续段以基础 T 为 P。parentConversationId 放入 `tags.parentSessionId`。脉冲取 created_at 或 Hook 时钟。完结受 SQLite 开始、首 Token、完成时间及 Stop 时钟影响，历史没有 Stop 时钟。
- **DeepSeek**（`index.ts`、`session.ts`）T 为 `S-起始事件seq-0`，独立压缩使用 summary 序号，无 P 和 K。已结算记录使用源事件及流时间，游标更新时间不参与。
- **OpenClaw**（`collector.ts`、`privacy.ts`、`session-parser.ts`、`plugin-delivery.ts`）优先 `S:entry:终止条目ID`。原生插件可退到 `S:run:runId` 或 `S:turn:开始毫秒`，历史可退到 `S:seq:组末序号`。仅有 sessionKey 时本地 S 用 `oc-sk:原键`。原生 P 取请求方会话关联的 Turn 提示，历史没有该映射。子代理角色统一为 subagent，agentId 只作为身份标签上报。缺条目的 R 可用 T 加序号，失败调用用 `T:err:callId`，汇总用末助手 ID 或 `T:summary`。插件用回调时钟，脉冲取 Turn 结束时间。历史按消息或节点时间和耗时还原，不能保证这些回退分支逐条对应。
- **OpenCode**（`plugin-config.ts`、`db-reader.ts`、`session-parser.ts`）T 为 `S:用户或隐式助手消息ID`，续段追加 `:cont:首个新seq`。父会话单列为身份标签。脉冲取 completed、created 或当前时钟，历史还考虑 idle 和工具派发时间。
- **Pi**（`extension.ts`、`session-parser.ts`）T 为 `S:锚点条目ID`，缺失则以行号定位，续段追加 `:cont:首个新行`。parentSession 用于排除复制的祖先，不作为 P。脉冲取消息时间或当前时钟，历史还使用条目时间、耗时及末工具时间。

K 由各入口可见的 workspace、cwd 或 session.directory 经 `core/normalizer.ts` 的 `resolveProjectKey` 解析。优先取 Git origin 完整仓库路径（保留命名空间，去除凭证、查询参数和 .git），其次取 Git 根目录名，最后取目录末级名。实时与历史可见的工作区、目录状态和 Git 配置可能不同。未识别到项目时省略 projectId。

## 统一转换、队列与传输

1. `core/normalizer.ts` 完成统计字段清洗。缺省 R 补 `T:sequence`，缺省或超出 int32 上限的 sequence 使用下标。单个 Turn 内重复 R 依次追加 `:下标`、`:下标:2` 等。ID 和 K 均不预哈希、不截到 128 字符。空 ID、内嵌 NUL、孤立代理码元、超过 4096 字节的身份输入由转换入口拒绝，只记录原因。
2. `core/wire.ts` 的 `transformTurnToV2` 和 `transformPulseToV2` 对每个上游分别使用同一套 HMAC 实现。S 用 session 域，T、P 共用 turn 域，K 用 project 域。R 用 `deriveRequestWireId(key, S, R)`，两个实参都是完整原值。普通标签按共享白名单校验，身份标签按指定域摘要，未知键丢弃。线上只传 identityVersion 2 和 32 位小写十六进制 ID，绝不传 projectKey。
3. `cli/hook.ts`、OpenClaw 原生插件及动态加载已安装 harness-core 的 OpenCode、Pi 插件在本机仍持有 S 时调用 `prepareRealtime`。IPC 携带本地上游 ID，Relay 按上游、Harness 和 projectId 分组，同一请求只取最新快照。转发前移除本地路由 ID，Relay 不解析或改写请求 ID。
4. `core/reporter.ts` 先转换再入队，每份队列文件只有一个上游绑定。HTTP、WS、回退、队列重试与死信恢复只接受 V2，沿用已有摘要。收到 E_CLIENT_UPGRADE_REQUIRED 后该版本暂停对应上游，不拆批、不回退。历史同步遇 429 按 Retry-After 或 WS 毫秒提示等待并重发原批，单批最多自动等待三次，等待提示上限为一小时，连续受限时保留断点和等待期限。实时有独立等待窗口。项目提示登记在遥测投递之后执行，不逐个历史分块等待。
5. `core/config.ts` 为上游配置持久化独立随机 localId。更换凭证不改变密钥，删除后重新添加会获得新绑定。密钥只存本机配置目录。`core/paths.ts` 下的可变状态统一进入 `state/v2/`，不导入旧游标、扫描索引、队列、重试或死信。历史和实时断点由独立本机密钥加密。setup、install 和 update 会替换旧套接字上的 Relay，首次全局 update 刷新已安装的 Hook 和插件，宿主按安装提示重载。
6. `core/project-label-store.ts` 每个上游维护一份项目登记清单，只存 projectId、当前片段或 null、登记状态和 labelRevision。部分模式仅在单独的登记接口发送遮罩片段，完全模式逐项清空。重试读取最新清单，迟到确认不能覆盖新意图，服务端版本更高时前进后重送。清空失败时唤起 Relay，运行期间每 30 秒重试，空闲退出后下次启动、sync 或 flush 继续处理待登记项目。切回部分模式后待项目再次出现才恢复片段。`toktaken status` 显示每个上游的模式、暂停状态和待清空数。
