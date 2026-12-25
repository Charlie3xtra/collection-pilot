# 集形 · 媒体准备与独立调度（1.1）

这是现有收藏项目的增量源码包，需与 `bridge-v1`、`web-ui` 和三平台采集器一起使用。服务器根目录 `/home/user/collection-pilot`，Node.js 24+，Linux ARM64，已安装 FFmpeg、whisper.cpp base、官方 yt-dlp Python zipapp。无需 Codex 或 Docker。

## 实际部署

公开地址 https://forms.ccccharlies.online，经服务器上现有 Cloudflare Tunnel 回源 `http://127.0.0.1:8787`。网页需要独立口令，见私有 `web-access.txt`，不要与源码一起上传。纯 IPv6 部署已暂缓；当前不需新增 Cloudflare 操作。

USB SSH 为 `user@172.16.42.1`；Wi-Fi 当前 `192.168.31.117`，随网络可能变化。两个地址都不是域名必须写死的回源地址。

## 调度与额度

`pipeline-config.json` 私有配置：

```json
{"enabled":true,"batch_size":5,"concurrency":5,"daily_limit":null,"coolapk_uid":"3867200","timezone":"Asia/Shanghai"}
```

`daily_limit:null` 明确取消应用每日次数上限；省略该字段仍默认 24，数字值按北京时间限制每日 worker 领取尝试。服务仍遵守上游 Google 额度和重试时间，应用取消上限不会增加提供方额度。一次尝试可能修正结果，不等于一次模型请求，也不承诺费用上限。任务锁与租约防止重复处理；三次内容失败后不再自动领取，额度、容量及连接错误另行冷却，不消耗内容次数。原结果、归档、笔记保留。

全历史由 `collection-backfill.service` 运行 `backfill.mjs` 持续调度，最多 5 个 Google Agent 独立处理，媒体单独串行生产，优先复用缓存；不会等待整批素材才启动模型。任务代次及每条 revision 存在 SQLite，重启恢复同一代。运行期间占用同一 `pipeline-analyze.lock`，普通分析 timer 跳过，采集 timer 继续收新收藏；本代结束后普通分析恢复。查看 `node media-v1/backfill.mjs --root /home/user/collection-pilot --action status` 和网页系统状态。暂停全历史需 `systemctl --user stop collection-backfill.service`，仅改 pipeline 配置不会暂停独立历史服务。

调度使用真实 `MemAvailable`，启动新模型进程要求至少 768 MiB、新媒体工作至少 1536 MiB，临时磁盘至少 3 GiB；swap 不计入可用 RAM。低于阈值暂停派发，不中断已有答案。下载、解码、ASR 与模型追加截图共用全局媒体锁。Google 两个型号共享额度池，额度不足池级等待恢复，不切换其他提供方。

`concurrency` 支持 1–5，`batch_size` 每批最多 5 条；增加并发不会提高每日额度。每个子进程仅领取一条独立租约，目录、候选结果和健康报告分别保存，完成后再汇总为全局健康。媒体按顺序准备，随后并发调用 Agent；不会五路同时运行 Whisper。共享额度探测加跨进程锁，额度状态更新加锁并原子替换，防止同名临时文件相互覆盖；一条旧请求的成功不能清除其他请求刚写入的额度耗尽标记。

`validation_items` 是显式的测试范围限制，会屏蔽其他收藏，全部测试条目结束后显示 `awaiting_validation`；日常全量整理应删除该字段。2026-10-21 已解除之前遗留的 3 条限制。单批试验可用独立私有配置运行 `node media-v1/pipeline.mjs --root /home/user/collection-pilot --mode analyze --config /home/user/collection-pilot/pipeline-parallel-trial.json`。共用同一分析锁，不能与日常批次重复领取；试验配置中的 5 条范围只限此次手动运行，服务下次按正常配置继续。

```sh
systemctl --user enable --now collection-sync.timer collection-analysis.timer
systemctl --user list-timers 'collection-*'
systemctl --user status collection-forms.service
journalctl --user -u collection-analysis.service -n 40 --no-pager
node media-v1/pipeline.mjs --root /home/user/collection-pilot --mode analyze
```

采集约每小时；普通增量分析完成约半小时后继续，每批最多五条。历史重整为上述持续独立服务。暂停普通流水线时将 enabled 改为 false，并停止两个 timer；已经运行的服务需要单独 stop 才会中止。

```sh
systemctl --user stop collection-sync.timer collection-analysis.timer
systemctl --user stop collection-sync.service collection-analysis.service
```

网页主动解读也使用同一 service 与额度；停 timer 不阻止用户手动启动，彻底暂停应设置 enabled=false。网页不会绕过平台验证。扫码/验证码仍需在原平台桌面完成；当前异常通知在网页，没有 Android App 推送或离站通知。

## 媒体与来源

`media-config.json` 配置 max_seconds=1800、max_video_mb=350、frame_count=8、平台浏览器 profile、转写 argv 和模型绝对路径。视频限制是单次处理和临时下载上限；长视频不会声明已全部看完。图文保存前 3 张压缩图片。保留原比例 JPEG、自动转写和 manifest，结束后删除完整视频与 WAV。

`cleanup.mjs` 在同步结束和网页维护周期清理超过 4 小时的中断 working 目录，核对目录边界并跳过活动进程，不删除归档截图或数据库。进程被强制中止时清理不是即时发生。

whisper.cpp 使用固定官方提交与校验 SHA256 的 base 模型；`download-ytdlp.py` 固定官方发行版和 SHA256。全新相同 Alpine 系统可参考 `setup-whisper.sh`，普通 Linux 需自行安装对应编译依赖并调整包管理步骤。8 GB ARM 设备可运行，但本地转写较慢，专有名词会有错字。

输入中的音频转写与关键帧带独立 source ID。Agent 可通过 MCP 视读、裁切或旋转，也可读取 `{materials_file}` 的本地截图路径；没有独立 OCR 服务。`audit_external:true` 对外部引文重新抓取核验，保存 source-audit；页面不可读或引用不匹配会让 Agent 修正一次。来源验证不能保证事实理解正确，字段不确定应留空并标为 needs_review。

## 更换 Agent

保留数据库、媒体和采集器，只替换私有 `analysis-worker.json` 的 argv：

```json
{
  "worker_name":"my-agent",
  "prepare_media":true,
  "timeout_seconds":900,
  "audit_external":true,
  "allow_proxy_dns":false,
  "argv":["/absolute/path/adapter","{job_file}","{result_file}","{result_schema}","{protocol_file}","{materials_file}"]
}
```

这是接口占位示例，按所选工具实际 CLI 编写适配器。当前 `agy-file.mjs` 为 Antigravity 可用实现，使用已登录的原生 CLI 与只读 MCP，外层负责领取/提交。其他工具支持非交互运行、图像读取、检索及 JSON 输出后才算完整适配。平台 Cookie 不交给分析 Agent。服务器的 Clash 使用假 IP DNS，因此当前私有配置 allow_proxy_dns=true；普通网络保留 false。

运行/健康文件：`pipeline-collect-last.json`、`pipeline-analyze-last.json`、`agent-health.json`、`analysis-attempts.jsonl`；详细材料与候选结果在 `materials/`、`agent-runs/`，均含私人收藏，请勿公开。

备份需包含 SQLite 一致性备份、私有配置、平台 profile、网页凭据和媒体；源码包不包含这些。不要在数据库运行时仅拷贝主文件而漏掉 WAL。旧版本备份在服务器 backups 目录。

## 验收

`node --test bridge-v1/tests/*.test.mjs web-ui/tests/*.test.mjs media-v1/tests/*.test.mjs`。截至本次更新，目标服务器通过 35 项测试（含真实 FFmpeg、额度池、备用模型、冷却、验收范围与独立 Agent 协议）。历史工具案例已有自动解读结果。新的餐厅和商品样例独立验收；软件测试不代表所有真实收藏已成功解读。失败会保留旧结果，不伪装成功。

## 2026-10-20 可靠性更新

新增标准 preflight_argv、agent-error.json 与 collection_defer 协议。基础队列继续支持任何文件、MCP 或 HTTP 执行者。基础设施错误不占用三次内容尝试；冷却期间所有 claim 均跳过该任务。外层只对格式/证据错误修正一次，所有模型调用及修正共用 timeout_seconds。

当前 Antigravity 适配器在领取前执行原生 `/usage`（缓存五分钟），识别共享额度及真实 UTC 重置时间。配额读取失败时等待，不盲目启动正文任务。默认及本机策略只使用 Google：私有 agent-models.json 为 `{"models":["gemini-3.8-flash-medium","gemini-3.8-flash-low"]}`。503 尝试另一可用的 Gemini 型号；两者共享 Gemini 额度，429 耗尽时等待重置，不切换到 Claude/GPT。EOF/超时退避，不作为内容错误反复修正。单次 worker 执行最多三次模型启动（含修正），每轮最多两次。后续冷却重试属于新执行，仍受每日任务限制。原生 CLI 内部可能自行重试，次数和计费不由此代码保证。适配器监测本次私有日志中的明确容量和额度错误，及时终止原生内部重试，给备用模型留出时间。通用协议仍支持显式配置其他模型，测试中的跨池模型是合成夹具，不会调用真实模型。

容量/网络错误按次数指数退避并加入抖动，最长约一小时；已知额度重置时间优先，登录异常显示需要重新登录。定时器是每轮结束后约半小时检查，所以页面时间是“该时间之后的批次”，不保证精确到秒。人工修复登录后可移除旧 agent-health.json 或等待冷却到期再执行服务；不要删除数据库中的租约。

agent-quota.json、agent-models.json、agent-health.json 与 agent-runs 均为本机私有运行数据。每日限制仍按 worker 任务启动计数，预检等待不计数；它不是模型 token 或费用硬上限。

可在 pipeline-config.json 配置 validation_items（内容 ID 数组）将定时解读限制为指定样例；验收完成前不处理其他历史内容。清空或删除此数组才恢复全量队列。更换 Agent 时同时修改 worker_name，避免继承旧执行者的全局额度等待；单条任务已持久化的冷却仍然保留。
