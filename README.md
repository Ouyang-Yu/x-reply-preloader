# X Reply Preloader (X 评论区预加载器)

> Preload X (Twitter) tweet replies on viewport dwell or hover for instant zero-latency opening, with built-in rate-limit protection.

为 X (Twitter) 打造的轻量后台回复预加载油猴脚本（Tampermonkey Userscript）。在你浏览时间线时，自动在后台静默预加载你可能会点开的推文回复列表，点击推文即可瞬间打开回复区，零额外感知延迟。

## 核心特性

- **双触发策略**：
  - **视口停留触发**：推文卡片在视口内稳定停留默认 `1000ms` 后自动触发预加载；快速滑走立即取消，不浪费请求。
  - **鼠标悬停加速**：鼠标悬停在推文卡片上默认 `250ms` 即优先预加载；提前移开立即取消。
- **智能过滤**：
  - 默认自动跳过 **0 回复** 推文（支持中/英/日/韩等本地化数字格式）。
  - 自动跳过 **广告 / 推广（Ad / Promoted）** 推文。
  - 自动排除嵌套引用推文（Quote Tweet）的 ID 干扰，并在推文详情页自动暂停后台预加载。
- **双协议拦截与在途请求合并**：
  - 同时兼容 X 的 `XMLHttpRequest` 与 `fetch` 网络层。
  - 若点击推文时后台预加载刚发出且仍在途，自动复用同一请求（In-flight Coalescing），绝不重复发包。
  - 任何异常或限流暂停状态均 **Fail-Open** 直接回退原生网络，不影响正常浏览。
- **智能平衡限流保护**：
  - 实时解析 `TweetDetail` 响应头中的 `x-rate-limit-remaining` 与 `x-rate-limit-reset`。
  - 剩余配额低于安全保留值（默认 `25`）时自动暂停后台预加载，待限流窗口重置后自动恢复。
  - 并发上限 `1~2` + 温和请求间隔；遇到 `HTTP 429` 自动进入冷却期，同时始终放行你的原生点击请求。
- **极简界面**：
  - 仅在已预加载的推文卡片右上角显示一枚半透明浅绿圆点（默认开启，可随时关闭）。
  - 全部配置与运行统计集成在油猴扩展菜单中，不入侵页面布局。

## 安装方式

1. 在浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（或 Violentmonkey 等兼容管理器）。
2. 选择以下任一方式安装：
   - **Greasy Fork 一键安装（推荐）**：[X 评论区预加载器 (Greasy Fork)](https://greasyfork.org/zh-CN/scripts/610996-x-reply-preloader)
   - **GitHub 直链安装**：[点击安装 `x-reply-preloader.user.js`](https://raw.githubusercontent.com/Ouyang-Yu/x-reply-preloader/main/x-reply-preloader.user.js)
   - **本地文件导入**：下载本仓库根目录的 [`x-reply-preloader.user.js`](./x-reply-preloader.user.js) 并导入到油猴管理器。
3. 刷新 `https://x.com` 或 `https://twitter.com` 即可自动生效。

### 本地构建

需要 Node.js 18+（无第三方依赖）：

```bash
npm run build
npm run check
npm test
```

## 油猴菜单设置说明

点击浏览器工具栏的 Tampermonkey 图标，在 **X Reply Preloader** 子菜单中可实时调整：

| 菜单项 | 默认值 | 说明 |
| --- | --- | --- |
| 预加载开关 | 开启 | 一键暂停或恢复所有后台预加载 |
| 预加载绿点提示 | 开启 | 控制推文卡片右上角的半透明绿色小圆点 |
| 跳过 0 回复推文 | 开启 | 跳过无回复推文，节省大量配额 |
| 视口停留延迟 | `1000ms` | 推文在视口稳定停留多久后开始预加载（范围 `100~15000ms`） |
| 鼠标悬停加速 | `250ms` | 鼠标悬停推文卡片多久后高优先级预加载（范围 `50~5000ms`） |
| 限流安全保留额度 | `25` | `TweetDetail` 剩余配额低于等于此值时自动暂停后台预加载（范围 `0~500`） |
| 查看统计与限流状态 | — | 查看缓存命中次数、在途合并次数、已跳过统计及当前剩余配额 |
| 清空预加载缓存 | — | 清空本地内存 LRU 缓存并移除卡片绿点 |

## 隐私、限流与安全说明

- **零第三方服务器**：脚本完全在本地浏览器运行，不会将任何推文内容、Cookie 或浏览记录发送至任何第三方服务器；所有缓存仅保存在当前页面内存（LRU）中，配置参数仅保存在油猴本地存储（`GM_setValue`）。
- **只读操作**：脚本仅发起与点开推文完全一致的只读 `TweetDetail` 查询，不会触发任何点赞、回复、转发、关注或写入行为。
- **不缓存错误响应**：非 HTTP 200 响应或包含 GraphQL `errors` 的响应绝不会被缓存，避免污染页面状态。
- **短 TTL 与 LRU 淘汰**：缓存默认最多保留 `80` 条、有效期 `3 分钟`（180s），兼顾实时性与内存占用。
- **安全余量与 Fail-Open**：即使后台预加载因配额不足或 429 自动暂停，你手动点击任何推文仍会直接走 X 原生请求，不会出现卡死或白屏。

## 开源协议

本项目基于 [GPL-3.0-only](./LICENSE) 协议开源。
