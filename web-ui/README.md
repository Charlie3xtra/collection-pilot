# 集形 FORMS · 私人收藏馆

已部署地址：https://forms.ccccharlies.online（Cloudflare Tunnel → 本机 8787）。当前局域网备用地址 http://192.168.31.117:8787；USB 连接电脑时为 http://172.16.42.1:8787，网络地址可能变化。纯 IPv6 入口按用户要求暂缓。网页访问口令见服务器 `/home/user/collection-pilot/web-access.txt`，或交付目录的 `private-web-access.txt`。口令与 SSH、社交平台登录相互独立，不要打包或公开。

## 界面和功能

包豪斯三原色、米白底、几何构成、杂志排版，包含卡片入场、悬停、详情对话框和地图交互；遵循系统减少动态效果设置。支持桌面与手机浏览、三种列表布局、搜索、来源/状态筛选、置顶、已读、私人笔记、图片画廊、原文和证据来源。默认手机杂志布局使用单列，网格模式提供紧凑浏览。1.1 版使用错落瀑布流和按类别变化的卡片，外露地址、用途、参考价格等简明信息；图片保留原始比例，默认“灵感漫游”混排，可切回“最近收录”。

七种展示模板：

| template | 展示用途 | 主要内容 |
|---|---|---|
| place | 餐厅、咖啡馆、景点、住处 | 图片、地址、参考价格、营业时间、有来源的坐标 |
| tool | 网站、软件、AI、Skills | 用途、官网、仓库、适用平台、收费说明 |
| product | 数码、家居、商品 | 图片、型号、参考价格、带来源的规格 |
| travel | 旅行路线 | 风景图片、目的地、天数、行程节点 |
| recipe | 菜谱 | 份数、时间、食材、制作步骤 |
| article | 文章与教程 | 阅读导语、摘要、信息来源 |
| video | 视频、图集、剧集 | 封面、时长、章节、原平台入口 |

左侧“展示模板”可体验全部七种结构。模板里的店铺、价格、路线和坐标明确标为演示，不写入真实收藏。

## Agent 自动选择

不绑定 Agent 厂商。现有 MCP 新增 `collection_templates`；HTTP Bridge 新增 `GET /v1/templates`（沿用原 Bridge 鉴权）；文件方式可读取 `bridge-v1/schemas/presentation.schema.json`。分析结果中的可选 `presentation` 与原协议兼容，完整结果仍需提交 `summary/entities/sources/unknowns` 等字段。

匹配优先级：用户手动选择 > Agent 的 `presentation.template` > 已提取实体类型 > 内容关键词建议 > 平台内容默认版式。关键词建议仅决定布局，不冒充 AI 分类。Agent 的分类和标签仍使用原 `categories/tags`。

例如结果中可增加如下片段；这是协议示例，source_id 必须实际存在于该结果的 sources 中：

```json
{
  "presentation": {
    "template": "place",
    "accent": "red",
    "place": {
      "name": "从来源确认的店名",
      "address": "从来源确认的地址",
      "price": {
        "text": "视频当时提及的参考价格",
        "status": "source_claim",
        "source_ids": ["original"]
      }
    }
  }
}
```

坐标必须提供 `lat/lng/coordinate_system/status/source_ids`；仅有来源的 WGS84 坐标绘制在 OpenStreetMap 上。GCJ02、BD09 不直接叠在 WGS84 底图；相应地点提供外部地图入口。推断、未知或无来源坐标不画标记。地图底图由浏览器访问 OpenStreetMap，需要网络；高德地图入口不要求本项目申请 JS API Key。

价格和参数显示“原文说法/外部核实/推断/未知”，来源保留原文与外部链接。不要为填满卡片编造字段。图片代理只接受库中记录的受支持平台 HTTPS CDN 地址；已有的哔哩哔哩和酷安 HTTP 图片地址转换为同站 HTTPS。任意第三方图片链接不保证能代理，当前酷安 CDN 有返回 567 的情况，会显示几何占位图。

已运行的 Agent 客户端如缓存了 MCP 工具清单，重新打开客户端或刷新 MCP 后再读取新模板和 Schema。

## 运行维护

运行环境：服务器 Node.js 24.18.1，ARM64/musl；前端无需构建，不需要 Docker。Leaflet 1.9.4 已随源文件部署，不依赖远程脚本 CDN。

服务器文件：

- `/home/user/collection-pilot/web-ui/`：网页服务与静态资源。
- `/home/user/collection-pilot/bridge-v1/`：Agent 标准协议和桥接服务。
- `/home/user/collection-pilot/collections.sqlite`：原收藏、任务、结果以及独立的网页个人状态。
- `/home/user/collection-pilot/web-auth.json`：加盐口令哈希。
- `/home/user/collection-pilot/web-cache/covers/`：封面缓存，上限约 200 MB，7 天有效期。
- `/home/user/.config/systemd/user/collection-forms.service`：已启用的用户服务；Linger=yes，重启后可随用户管理器启动。

```sh
systemctl --user status collection-forms.service
systemctl --user restart collection-forms.service
journalctl --user -u collection-forms.service -n 60 --no-pager
curl http://127.0.0.1:8787/health
```

备份应覆盖 SQLite 的一致性备份、web-auth.json、web-access.txt 和 bridge-v1/web-ui 源码。部署前的数据库与 Bridge 已保存在服务器 `backups/before-forms-20261019T155818Z/`。不要在服务运行时仅复制 SQLite 主文件而漏掉 WAL。

新增的 `web_item_state` 保存置顶、已读、笔记和手选模板；不会修改原平台收藏。`web_sessions` 保存会话哈希，登录有效期 30 天。图片、列表和详情接口需要登录；写入还有同源与请求标识检查。公网 HTTPS 已接通；服务仅信任现有 Tunnel 的代理设置，并在 HTTPS 下使用 Secure、HttpOnly 登录 Cookie。网页口令和平台登录独立。

### 归档

卡片右下角和详情底部均可一键归档，左侧“归档”可查看、搜索、按来源和解读状态筛选，再点击“恢复”放回主页。归档是独立于 Agent 分类的个人状态，普通列表、搜索、置顶、未读、类型统计、首页推荐和地点地图排除归档内容。图片、分析、笔记、置顶、已读和手选模板保留；重新采集和分析不会恢复已归档条目。归档不暂停后台解读。

服务启动时自动为旧版 `web_item_state` 添加 `archived INTEGER NOT NULL DEFAULT 0` 与 `archived_at TEXT`，可重复执行。`PATCH /api/item?id=…` 接受 `{"archived":true}` 或 `{"archived":false}`，沿用网页登录、同源和 `X-Collection-Request: 1` 保护。列表 `GET /api/items?view=archived` 只返回归档；默认列表排除归档。详情始终可读取。`GET /api/overview` 的 `total` 与各内容统计表示未归档条目，另有 `archived`、`all_total`。恢复后 `archived_at` 清空。

## 媒体解读和后台运行

网页详情可点击“解读这条 / 重新解读”。任务先进入服务器队列，保留旧结果直到新结果校验成功；不是每次打开卡片都调用模型。`pipeline-config.json` 控制启停和额度；默认每批 2 条、每天最多 24 次任务尝试，失败也计数，一次尝试可在同一租约内修正结果一次，因此不是严格的模型请求次数或费用上限。

三平台每小时采集；分析批次结束约半小时后再启动，避免慢设备重叠运行。人工请求优先，其次新增收藏，历史逐步补齐。平台或 Agent 登录失败、采集失败、AI 运行错误会在网页提示。目前没有独立 Android App、App 推送、统一二维码登录面板或离站通知；验证码仍需在原平台登录桌面完成。

媒体准备使用 FFmpeg、whisper.cpp base 和 yt-dlp。视频临时获取上限 350 MB，处理前 30 分钟，抽取约 8 张关键帧；音频本机转写，图像交给所选 Agent 读取。图文内容归档前 3 张图。完整视频与音频在任务结束时删除；中断残留超过 4 小时且无活动准备进程时清理，保留压缩截图、转写与来源。ARM 服务器的语音识别速度和专有名词准确率有限，缺失材料会写明。

Agent 输出先经 JSON Schema、来源引用和原文连续引文检查。已启用的执行器还会重新抓取最多 4 个外部页面核验引文，再允许入库。网页无法访问、无明确证据或语音错字时应标为待核实，不应填写猜测地址或价格。程序检查来源与格式，不能保证所有语义判断正确。

详细安装、调度、恢复和更换执行器见同包 `media-v1/README.md`、`bridge-v1/README.md` 与 `AGENT_PROTOCOL.md`。

## 验证范围

2026-10-20：服务器完整测试 22 项通过，无跳过；覆盖 MCP/HTTP/文件往返、只读 MCP、租约与一次修正、来源校验、真实 FFmpeg 抽帧与图像比例、临时媒体失败清理、过期残留清理、网页登录和 CSRF。

真实收藏 1,164 条：哔哩哔哩 368、抖音 558、酷安 238。已用一条工具视频与一条探店视频完成真实转写和关键帧保存，工具结果包含官网、GitHub 仓库和授权信息；餐厅仍有待核实字段。已有少量真实解读不代表全部历史内容已完成分析。53 条原文不可用或详情缺失保留在库。

```sh
node --test bridge-v1/tests/*.test.mjs web-ui/tests/*.test.mjs media-v1/tests/*.test.mjs
```
