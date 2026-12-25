# 收藏系统：可替换 Agent 的接口原型

## 目的与目前范围

收藏采集、任务队列、分析结果和后续网页/App 都属于你自己的系统。WorkBuddy、Antigravity 或其他 Agent 只负责领取任务、读取材料、分析并提交结果。更换执行者不需要迁移平台登录态或重建收藏库，也不要求登录 Codex。

这里的“标准格式”是本项目公开、带版本号的 JSON 协议：输入和输出使用 JSON Schema 2020-12 校验，传输提供标准 MCP、HTTP 和命令行。它不是声称所有 Agent 原生支持同一种业务任务；执行者须至少支持其中一种接入方式。

```mermaid
flowchart TD
  T[任意定时调度器] --> C[独立采集程序]
  C --> DB[(收藏与任务库)]
  DB --> P[MCP / HTTP / JSON 文件]
  P --> A[任选 Agent 或模型程序]
  A --> V[校验格式、租约和引用]
  V --> R[(分析结果)]
  R --> U[后续网页 / 安卓 App]
```

已包含：B 站、抖音、酷安的采集脚本；按内容 ID 去重；任务租约；最多三次尝试；严格结果校验；来源引用；结果读取；三种 Agent 入口。采集器只读收藏，取消收藏不会删除本地历史。

已进一步完成 Antigravity CLI 1.4.2 的真实账号复用、独立进程状态读取、单条真实任务领取、分析、提交与读回，程序正常退出。首条样例为《凡人修仙传》第80话，状态为 needs_review；它没有取得视频转写和关键帧。当前累计 1 条真实分析结果，剩余 1,106 条排队。

尚未包含：完整视频下载/转写/抽帧流水线、餐厅和软件案例的分析验收、长期运行监控、过期登录通知、网页和安卓 App。当前任务明确标注元信息、摘要及材料缺口，不能把接口可运行等同于已经理解视频。首条试验约 4 分 40 秒，正式批量处理前需要控制检索次数、精简工具调用并继续验收内容质量。

## 文件与安装

便携源码包的目录布局：

```text
collection-pilot-portable/
  package.json / package-lock.json
  sync-bilibili.cjs
  sync-douyin.cjs
  coolapk-public.cjs / sync-coolapk.cjs
  vendor/coolapk/LICENSE / auth_blob.b64
  bridge-v1/
    cli.mjs / collect.mjs / bridge.mjs
    http.mjs / mcp.mjs / worker.mjs
    AGENT_PROTOCOL.md / schemas/ / examples/ / tests/
```

服务器本地执行需要 Node.js 24 或更新版本。在便携包根目录运行 `npm ci`，然后 `npm test`。包内不含数据库、账号 Cookie、密码、Token、模型登录态或 node_modules。

三平台采集器目前针对已验证的 Linux 环境：Chromium 在 `/usr/bin/chromium`。B 站使用独立浏览器目录 `headless-profile`；抖音使用已有 Wayland 桌面及其独立浏览器目录，需要先手动完成平台登录。复制源码到另一台机器不会自动带上登录态，也不保证非官方平台接口长期不变。酷安测试读取公开收藏，不需要账号登录；收藏变为私密后不再保证可读取。

本次服务器目录是 `/home/user/collection-pilot/`，接口代码在其 `bridge-v1/` 下。以下命令在这个目录执行；更换数据目录时加 `--root /absolute/data/directory`。

```sh
node bridge-v1/cli.mjs status
node bridge-v1/cli.mjs jobs preview --platform douyin --limit 1
node bridge-v1/cli.mjs collect --platform all --coolapk-uid YOUR_COOLAPK_UID
node bridge-v1/cli.mjs jobs seed
node bridge-v1/cli.mjs results list --limit 20 --offset 0
```

`collect` 顺序运行固定采集脚本，再将可处理记录加入队列；不是用大模型操作收藏页面。`seed` 可重复执行，不重复建任务。现有 v1 任务保存建任务时的材料快照；重新分析已完成记录需要后续显式提供版本或重分析功能，不能靠重复 seed 达成。

## 方式一：MCP，适合 WorkBuddy / Antigravity

官方文档确认 [WorkBuddy 支持 MCP 与 CLI 连接器](https://open.workbuddy.cn/docs/connector)，[Antigravity 支持 MCP](https://antigravity.google/docs/mcp?hl=en)。本项目通过官方 MCP SDK 验证接口；Antigravity CLI 已在 ARM64 musl 服务器完成一条真实任务往返，WorkBuddy 和 Antigravity 图形客户端尚未验证。

同机连接：使用 `examples/mcp-local.json`，填写实际绝对路径。客户端启动 `mcp.mjs`，通过 stdio 通信；进程读取同机数据库。此方式本机需 Node.js 24+，并且该账号有数据目录权限。

Agent 在电脑、数据在服务器：先在服务器启动下面的 HTTP 服务；再在电脑配置 `examples/mcp-remote-via-stdio.json`。电脑上的 MCP stdio 适配器调用服务器 REST API，不在电脑上采集收藏。适配器本身不读取 SQLite，但需要安装 MCP SDK；完整包统一建议 Node.js 24+。

注意：`http.mjs` 提供的是 REST API，不是远程 Streamable HTTP MCP 端点。不要把 REST 地址直接填进客户端的远程 MCP `serverUrl`。本版使用“本地 stdio MCP → 远程 REST”的桥接方式。配置文件外层字段以所用客户端的官方说明为准；示例中的路径、域名和 Token 都要替换。

提供的工具：

| MCP 工具 | 用途 |
|---|---|
| collection_status | 收藏数量、采集状态、队列状态 |
| collection_results | 分页读取已有分析结果 |
| collection_seed | 为已有收藏建立缺失任务 |
| collection_claim | 领取任务和独立租约 |
| collection_result_schema | 获取结果 Schema |
| collection_submit | 提交结果；格式和引用不合格则拒绝 |
| collection_fail | 释放失败任务，最多三次尝试 |
| collection_defer | 基础设施错误冷却至 retry_at，不消耗内容尝试 |

给 Agent 的执行说明见 `AGENT_PROTOCOL.md`。每次建议领取一条，处理完成后再领下一条，避免批量领取后排队导致后面的租约到期。

## 方式二：HTTP API，适合其他后端或模型程序

```sh
node bridge-v1/cli.mjs auth init
node bridge-v1/http.mjs --host 127.0.0.1 --port 8768
```

`auth init` 生成权限为 0600 的 `bridge-api-token`，只输出文件路径。服务读取该文件，也可由环境变量 `COLLECTION_BRIDGE_TOKEN` 注入。除健康检查外，所有接口都要求 `Authorization: Bearer <token>`。

服务默认只监听本机。跨设备接入需要另行配置 HTTPS 域名、反向代理或内网访问路径；当前没有启用公网入口。Cloudflare 域名可以用于后续入口，但不能把 API Token 当作社交平台登录凭据。

| 方法 | 路径 | 输入/用途 |
|---|---|---|
| GET | /health | 无认证，仅版本和健康状态 |
| GET | /v1/status | 系统状态 |
| GET | /v1/schemas/job | 输入 Schema |
| GET | /v1/schemas/result | 输出 Schema |
| GET | /v1/jobs/preview?limit=1&platform=douyin | 只读样例，不领取 |
| POST | /v1/jobs/seed | `{}`，创建缺失任务 |
| POST | /v1/jobs/claim | `{ "worker": "my-agent", "limit": 1, "lease_seconds": 900 }` |
| POST | /v1/results | `{ "lease_token": "…", "result": { … } }` |
| POST | /v1/jobs/fail | `{ "job_id": "…", "lease_token": "…", "error": "…" }` |
| POST | /v1/jobs/defer | `{ "job_id": "…", "lease_token": "…", "error": "…", "retry_at": "ISO 时间" }` |
| GET | /v1/results?limit=20&offset=0 | 已保存结果、内容 ID 与提交时间 |

每个任务都有稳定 job_id。领取返回独立 lease_token，有效期 60～7200 秒。过期任务在下一次领取时回收；旧令牌不能提交。三次内容尝试耗尽后状态变为 failed，保留错误供后续处理。额度、模型容量、网络及登录错误应通过 defer 指定未来七天内的 retry_at，冷却期间所有领取入口均跳过该任务，不消耗内容次数。相同结果与令牌的重复提交幂等，JSON 对象键顺序不影响判断；不同结果返回 409。

结果的 JSON Schema 校验、来源 ID、引文与输入文本的匹配属于程序校验；启用 `audit_external` 的文件执行器会实际抓取外部页面并匹配引文；直接 MCP/HTTP 提交仍需执行者自行保证真实检索。程序不能保证事实的语义正确。

## 方式三：命令行与文件，适合任意支持非交互运行的 Agent

把 `examples/worker.example.json` 复制到私有配置目录，改成你选定 Agent 的实际启动命令。示例参数是占位接口，不是 WorkBuddy 或 Antigravity 的真实 CLI 参数。先确认该工具支持无人值守调用、读取输入文件和写出结果 JSON。

```sh
node bridge-v1/worker.mjs --config /absolute/private/worker.json --limit 10
```

适配器每次领取一条任务，写入 `agent-runs/<job-id>-<random>/job.json`，替换 argv 中的输入/输出路径，等待外部命令写出结果，再校验入库。调用不经过 shell。运行目录和日志按私有目录保存；其中包含收藏材料，需按个人数据管理。

占位符是 `{job_file}`、`{result_file}`、`{protocol_file}`、`{result_schema}`、`{materials_file}`。最后一个 JSON 文件提供已归档截图的本地路径和来源 ID；也可通过 MCP 的 `collection_material` 或 HTTP `/v1/material` 读取并按比例裁切、旋转。Agent 只写 result JSON，无需知道租约或访问数据库。单次调用超时/失败会释放任务，退出本轮；下一轮再尝试。CLI 正常退出码为 0，错误为 1，采集部分失败或外部执行失败为 2。

## 定时运行与 AI 接入

调度器和 Agent 是独立选择。这台服务器实际运行 systemd 用户管理器并启用 Linger；现已提供 `media-v1/collection-*.service/.timer`，采集约每小时一次，分析批次完成约 30 分钟后继续，每批 2 条、每日 24 次任务尝试。当前部署与运维步骤见 `media-v1/README.md`。其他机器可以使用 cron 等调度器运行同一个 `pipeline.mjs` 命令。

模型可以由 harness 自己调用，也可换成模型 API 程序，只要遵守输入输出协议并能无人值守。更换 `analysis-worker.json` 的 argv 即可替换执行端；平台浏览器登录状态留在服务器独立配置，不需要重新采集。媒体截图、转写、模板 Schema、租约、校验和网页均可复用。WorkBuddy 图形客户端在本机服务器的无人值守行为仍未实际验证，不能保证任意产品无需适配即可启动。

当前 Antigravity 原生 ARM64 musl CLI 已完成真实工具视频和探店视频往返。它通过受限只读 MCP 读取截图，由外层 worker 领取和提交结果；使用 `--sandbox`，不更改用户原有全局权限。上游 API 连接、账号配额和 CLI 登录刷新仍依赖该产品；出现错误时保留旧解读，有限重试，网页显示异常。不要把任何执行器的 OAuth 凭据写入任务或打包。

第三方签名适配参考 [coolapk-desktop](https://github.com/daimiaopeng/coolapk-desktop)，保留其 MIT 许可证于 `vendor/coolapk/LICENSE`。平台接口可能变化，采集适配器需要维护；更换 Agent 无法消除平台侧限制。
