# 接入其他 Agent

当前已完成接口和协议验证，并通过 Antigravity CLI 跑通状态读取及一条真实收藏的领取、分析、提交和读回。生产调度、统一扫码通知及完整视频解析还未完成。正式批量执行前继续验收餐厅和工具推荐案例。

## 先选择执行位置

用户希望优先在 Linux 服务器执行。已进一步验证 Antigravity CLI 1.4.2 的 ARM64 musl 包能在本机启动，检查记录见同级输出目录的 `antigravity-server-compatibility.md`。本机执行无需采用下面的电脑 SSH 连接方案；SSH 方案保留为其他客户端的可选入口。

| 执行位置 | 连接方式 | 需要准备 |
|---|---|---|
| 电脑上的 WorkBuddy / Antigravity | 本地 stdio MCP 经 SSH 连接服务器 | 电脑有 SSH；一次性配置不需要交互输入密码的 SSH 认证 |
| 电脑或其他机器上的 Agent | 本地 stdio MCP 转发至服务器 REST | 客户端 Node/依赖、可访问的后端地址、API Token |
| 与收藏库同一台服务器上的 Agent | MCP 直接读取本机数据库 | Node.js 24+、目录读取权限 |

WorkBuddy 官方支持本地 stdio MCP；Antigravity 也提供 MCP 配置。具体配置入口及外层字段以各客户端文档为准：[WorkBuddy](https://open.workbuddy.cn/docs/connector)、[Antigravity](https://antigravity.google/docs/mcp?hl=en)。

## 推荐先试：电脑通过 SSH 连接

这个方式不需要先部署公网 HTTP 服务，也不要求电脑本地安装 Node.js。SSH 在服务器执行现有的 MCP 程序，工具输入/输出经标准输入输出传输；这不是 SSH 端口转发。

前置条件：电脑能连接 `user@192.168.31.133`，并且 Agent 启动的 SSH 进程无需人工输入密码或密钥口令。可以使用 SSH 密钥和已解锁的 ssh-agent。普通的交互式密码登录无法直接用于无人值守 MCP。

本次检查发现当前电脑尚不能以 BatchMode 直接登录该服务器。`examples/mcp-via-ssh.json` 是待配置模板，尚未完成实际 SSH MCP 客户端验收。不要把服务器密码放进 MCP JSON。

一次性配置好 SSH 认证后，在 PowerShell 中检查下面的命令；路径改成实际密钥路径：

```powershell
ssh -T -o BatchMode=yes -i C:/Users/YOUR_USER/.ssh/collection_bridge user@192.168.31.133 /usr/bin/node --version
```

能直接返回 Node 版本且不提示输入凭据后，把 `examples/mcp-via-ssh.json` 添加到所选客户端的 MCP 配置，修改其中的密钥路径。Agent 将能发现 collection_status、collection_claim、collection_submit 等工具。

## 第一次验收

先发送只读指令：

> 调用 collection_status，报告各平台收藏数量和任务队列状态。暂时不要领取或提交任务。

截至 2026-10-19 的已验证记录为 B 站 368、抖音 554、酷安 238，队列 1,107 条；以后采集新增后数量可能变化。

再让 Agent 阅读 AGENT_PROTOCOL.md 并发送：

> 调用 collection_result_schema，然后通过 collection_claim 只领取 1 条任务，worker 使用你的执行者名称，lease_seconds 设为 1800。按协议读取实际可访问的材料，整理中文摘要、分类标签、实体和带来源的事实。无法读取视频或无法确认信息时明确标记材料不足。使用 collection_submit 提交；内容错误调用 collection_fail，额度/容量/网络/登录异常调用 collection_defer 并提供未来的 retry_at。本轮只处理 1 条。

之后调用 collection_results，核对结果已保存、原始信息与外部核实有区别、缺失信息没有被编造。不能只以出现一段聊天总结作为接入完成的证据。

## 其他连接方式

如果 Agent 本身就在服务器运行，使用 `examples/mcp-local.json`：入口是 `/home/user/collection-pilot/bridge-v1/mcp.mjs`，数据目录是 `/home/user/collection-pilot`。

如果采用 REST，先按 README 启动后端并配置网络地址及 Token，再使用 `examples/mcp-remote-via-stdio.json`。当前 REST 服务没有公网地址；它也不是能直接填入远程 MCP serverUrl 的 MCP 端点。

## 最后配置自动运行

MCP 只提供工具，不会自动唤醒 Agent。真实样例验收后，再确定执行频率、选择所用工具支持的定时入口、配置失败通知与开机恢复。电脑上的 Agent 运行时需要电脑在线；要完全依赖服务器，则执行者或其可调用的模型程序也必须能在服务器运行。
