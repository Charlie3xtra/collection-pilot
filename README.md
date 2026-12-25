# 集形 FORMS 2.2 源码包

部署于 https://forms.ccccharlies.online，用户服务器 /home/user/collection-pilot。

这是三平台收藏采集 + 标准 Agent Bridge + 多媒体准备 + 私人网页的源码快照。包含固定 npm 锁文件，使用 Node.js 24+。不包含数据库、平台 Cookie、网页口令、Agent OAuth、模型、Agent 二进制或已收藏媒体。

- 网页设计、模板和 API：web-ui/README.md。
- MCP / HTTP / 文件协议与更换 Agent：bridge-v1/README.md、AGENT_PROTOCOL.md。
- 媒体依赖、调度、额度、故障恢复：media-v1/README.md。

新机器先 npm ci，准备 Chromium 及平台独立登录 profile，再参考 media-v1/setup-whisper.sh 安装 FFmpeg/whisper.cpp/yt-dlp（其 apk 命令针对当前 Alpine 系统）。创建私有 media-config.json、analysis-worker.json、pipeline-config.json，调整所有绝对路径和 systemd 单元路径。当前 CLI 登录凭据留在原服务器，不能仅靠源码包自动恢复。

先用隔离数据运行 node --test bridge-v1/tests/*.test.mjs web-ui/tests/*.test.mjs media-v1/tests/*.test.mjs，再手动采集和解读一条真实收藏，通过后启用两个 timer。网页首次启动生成独立 web-access.txt；源码包不要携带该文件。

本包复用的第三方组件许可证见 web-ui/public/vendor 与 vendor/coolapk。平台接口和 Agent 上游可能变化，需持续维护。纯 IPv6 入口目前暂缓。

2.1 新增持久化全历史重整：`node media-v1/backfill.mjs --root DATA_ROOT`，最多 5 个 Google Agent 滚动执行，一条完成立即补位。下载、解码、转写全局单工，复用已有截图和转写；保留所有旧结果、归档和笔记。`backfill-last.json` 向网页提供本代进度。重启复用同一代任务；查看状态用 `--action status`，明确新一代才传新的 `--run-id`。不可用原文和三次内容失败单独计数，不冒充已完成分析。

地图补查统一为 MCP/HTTP/CLI 的 `collection_research(action=places,query=名称,city=城市)`，默认检索公开地点页，实际正文可读后才保留为证据；同名商户仍需核对。无 Key 即可使用。可选的高德官方 Web 服务适配器需要另行在私有 `maps-config.json` 配置 `provider:"amap_api"` 和 Key，默认不启用。

2.2 的 `places` 会先通过正常浏览器操作直接进入百度地图查店，读取实际可见的商户名称、地址及当前页面链接；不是只从搜索引擎寻找地图页面。失败后再补查其他公开地点页。每条保留候选身份与城市匹配状态，由 Agent 对照原收藏的招牌、菜单、道路和分店。公开商户页支持 JSON-LD、携程页面的主商户结构化字段及正常 DOM 渲染；附近推荐商户、验证页、搜索摘要都不能冒充目标店的地址。

普通搜索默认使用 Bing 与搜狗；私有 `research-config.json` 可用 `search_engines:["bing-rss","sogou-html"]` 或 `duckduckgo-html` 调整两个来源。搜索按名称和城市相关性切换引擎，最多解析 3 个正常搜索跳转。公开页面按站点选择本机直连或用户现有代理，在同一时间预算内最多补试另一条普通网络路径；登录边界和 429 频控不切换路径。地图浏览器每次最多 25 秒、3 个候选，低内存或占用时返回 busy；不共用平台登录 profile，不自动完成验证码。
