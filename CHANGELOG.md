# 开发过程记录 (Development Log & Changelog)

本文档记录 `agy-context-xray`（Context X-Ray）从调研、架构设计到 UI 迭代与边界验证的完整开发过程。

---

## v1.1.1 — 修复普通重启后原生状态条消失（持久化宿主动态调试端口）(2026-12-29)

### 根因
- Antigravity 主进程仅在命令行带 `--remote-debugging-port` 时才写 `DevToolsActivePort`；其 `dist/main.js` 甚至会在检测到无该参数时主动删除残留端口文件。
- `v1.1.0` 的 Sidecar 自动桥接本身正常（22:05 普通重启后已由新版 Sidecar 持有锁并运行），但宿主主进程命令行不含调试参数，`DevToolsActivePort` 缺失，桥接只能停在 `waiting-host / DevToolsActivePort not found`，因此状态条无法注入。
- 22:05 启动日志显示主进程命令行为 `"E:\ai\antigravity\Antigravity.exe"`（无参数）；仅修改开始菜单快捷方式参数无法覆盖直接启动 exe、Windows 搜索等启动方式。

### 修复
- 新增 `tools/enable-host-cdp.mjs`（命令 `npm run host:enable-cdp` / `host:check-cdp` / `host:restore-asar`）：
  - 读取并验证 `resources/app.asar` 头部，在 `dist/main.js` 的 `"use strict"` 后幂等插入约 480 字节 bootstrap：无 `remote-debugging-port` 时调用 `app.commandLine.appendSwitch("remote-debugging-port", "0")` 与 `appendSwitch("remote-debugging-address", "127.0.0.1")`，放在 `requestSingleInstanceLock` 与端口清理逻辑之前。
  - 不改动既有 packed 文件数据区；将新 `dist/main.js` 追加到数据区尾部，仅更新其 header `offset` / `size` / SHA-256 integrity，重建头部并完整校验临时归档后再原子替换；首次修改前备份为 `resources/app.asar.pre-xray.bak`。
  - 自带 `--check` 与 `--restore`；Antigravity 升级替换 `app.asar` 后重新执行一次即可。
- 实机验证：
  - 关闭 Antigravity 后对 `E:\ai\antigravity\resources\app.asar` 应用补丁（新增 485 字节，main 50042 → 50527 字节，备份 11,288,863 字节）；
  - 以**无任何参数**直接启动 `Antigravity.exe`，主进程命令行仍为 `"E:\ai\antigravity\Antigravity.exe"`，但 `DevToolsActivePort` 正常生成，动态回环端口 `57521` 可连接；
  - 新版 Sidecar 自动接管（`lock.kind = sidecar`、`phase = injected`、`attached = 1`），首页新对话输入框下方先显示占位条；打开最近会话后正常显示 `311 tok/s · 缓存命中 0%`，与 `.surface-composer` 同宽 768px、间距 4px；
  - 对应 `tests` 30/30 仍全部通过。
- 文档/状态提示更新：`host-bridge` 在缺失端口时提示运行 `node tools/enable-host-cdp.mjs` 并完全重启；README 增加「重启后状态条消失的排查」。

---

## v1.1.0 — 原生输入框正下方 Token 速度 / 缓存命中率状态条 (2026-12-29)

### 功能目标
- 保留 `elvisc06/antigravity-context-viewer` 的「在原生聊天输入框正下方显示 Token 速度与缓存命中率」体验，但按用户要求只保留这两项指标，作为 Context X-Ray 内置的极简状态条，不再加载 AGY-Context 的重型面板。
- 按用户明确授权，通过未公开的本机 `DevToolsActivePort` CDP 对宿主主窗口做运行时 DOM 注入；**不修改 `app.asar`、不写宿主文件或数据库、不改语言服务二进制**。

### 实现内容
- **`sidecars/xray/lib/live-telemetry.mjs`**：
  - 通过本机回环只读 `GetCascadeTrajectoryGeneratorMetadata` 获取每条生成的 `usage`、`timeToFirstToken`、`streamingDuration`。
  - 从 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`（Sidecar 环境）或 `~/.gemini/antigravity/daemon/hub_*.json` 发现当前语言服务；仅接受 `127.0.0.1` / `localhost` / `::1`，不发送凭据到任何外部地址。
  - 精确速度 = `outputTokens / streamingDuration`（含思考与正文）；会话缓存命中率 = `ΣcacheReadTokens / Σ(inputTokens + cacheWriteTokens + cacheReadTokens)`，均为会话级加权口径。
  - `GeneratorMetadataLedger` 首次读取完整快照，之后只拉取 `totalCount - 1` 起始的末尾/新增记录；替换仍在变化的末条记录时先扣除旧贡献避免累计重复，每 30 秒或异常时自动全量校准。若生成中元数据提供中间输出量，则用滑动 EMA 估算实时速度，最终完成后切换到精确值。
- **`sidecars/xray/host/composer-bar.js`**：
  - 自包含、幂等、零依赖的 DOM 注入脚本；将状态条直接插在 `.surface-composer` 之后（`[data-testid="agent-input-box"]` 内），与输入框同宽居中，不改变原生输入框结构。
  - 仅显示 `tok/s` 与 `缓存命中 %`（非中文界面自动切为英文 `Cache hit`），悬停 tooltip 提供 Token 数、耗时、TTFT、模型与缓存读取明细。
  - 使用宿主主题 CSS 变量（`--muted-foreground` / `--foreground` / `--border`），650ms 轻量心跳自动补挂被 React 移除的状态条；点击不抢输入框焦点。
- **`sidecars/xray/lib/host-bridge.mjs` + `composer-bridge-cli.mjs`**：
  - 读取 `%APPDATA%\Antigravity\DevToolsActivePort` → `/json/list` → 仅选择回环 Antigravity 主窗口的 CDP page target；校验 WebSocket 必须为同端口 `ws://…/devtools/page/…`。
  - 每 650ms 推送轻量速度/缓存快照；页面刷新、会话切换、宿主重启后自动重新注入；DOM 状态条缺失时自动重注脚本。
  - 单实例锁 + 禁用标记 + 状态文件：位于 `sidecar_data/agy-context-xray/xray/composer-bridge.*`；CLI 提供 `attach`（分离后台进程/热启用）、`detach`（移除 DOM 并禁用）、`status`（含 DOM 实测探头）、`run`。
  - 原生 Sidecar 启动后自动接入（`XRAY_COMPOSER_BAR=0` 可关闭）；若独立桥接进程已持有锁则自动跳过，避免重复注入。
- **`sidecars/xray/main.mjs`**：新增 `/api/bridge-status` 健康/状态端点，并在 Native Sidecar 模式自动启动桥接控制器。
- **测试**：新增 `tests/live-telemetry.test.mjs`、`tests/host-bridge.test.mjs`，覆盖时长解析、流式速度/加权缓存命中口径、增量尾更新/替换/重置、实时估算切换、回环 origin/CDP 目标过滤、锁定互斥、注入表达式求值等；全套 **30/30 通过**。
- **实机验证**：在 Antigravity 2.43.1 原生窗口（1177×810，深色，zh-CN）注入成功：状态条与输入框同宽（768px）、位于 `.surface-composer` 正下方 4px，显示 `153 tok/s · 缓存命中 94%`（与原始会话 RPC 数值 518 tok / 3.3757s、34,862,111 / 37,102,148 一致）；切换会话、发送真实测试消息（`309 tok/s`）、刷新页面后均自动更新/重新挂载。

---

## v0.4.1 — 移除外部悬浮条与 v0.4.0 测速实验功能，回退至纯净 v0.3.0 基线 (2026-12-29)

### 变更说明
- 实测 Windows 透明悬浮条在窗口焦点切换、DPI 缩放定位与实时速度体验上存在较多缺陷，实际效果不佳。
- 按用户反馈彻底移除 `hud/` 悬浮条、`sidecars/xray/lib/telemetry.mjs`、`/api/telemetry` 与 v0.4.0 界面实验改动，完整回归至稳定纯净的 v0.3.0 基线（仅保留原生 Sidecar 全局上下文洞察与单会话透视能力）。

---

## v0.4.0 — 实时 Token 速度 / 缓存命中遥测内核 + Windows 零侵入对话栏透明悬浮条 (2026-12-29)

### 架构设计
- 在严格恪守「零 `app.asar` 补丁 / 零 CDP 注入 / 零额度消耗」的前提下，采用 **双层零侵入方案** 实现「模型选择右侧、权限选择左侧」的实时 `tok/s` 与缓存命中率展示：
  1. **共享只读遥测内核** (`sidecars/xray/lib/telemetry.mjs`)：同时驱动 Sidecar 插件 API (`/api/telemetry`、`/api/context`) 与外部桌面悬浮条。
  2. **Windows 原生透明悬浮条** (`hud/`)：通过公开 Win32 窗口 API 自动跟踪 Antigravity 窗口焦点与边界，支持拖动/方向键逐像素校准后锁定鼠标穿透 (`WS_EX_TRANSPARENT`)，视觉无缝融入对话输入框空位。

### 改进内容
- **毫秒级耗时解码与速度算法升级**：
  - `sidecars/xray/lib/proto.mjs` 新增 protobuf `google.protobuf.Duration` 的 `nanos` 字段解码（修复 1 秒内高速生成被截断为 0 的问题），并在合并多条 `gen_metadata` 记录时保留有效 `ttftSec`/`streamSec`。
  - `sidecars/xray/lib/telemetry.mjs` 实现三级测速优先级（`host_db` 精确流式耗时 → 排除人类 `USER_INPUT` 等待与 1s ISO 量化尖峰的机器步骤差 → 尾部 `mtime`），并加入最近 5 轮加权滚动平滑（`displayTokPerSec`）及主会话优先（自动跳过后台 Subagent）机制。
- **插件前端速度与缓存深度增强**：
  - 单会话「上下文透视」KPI 升级为 6 项：新增 **输出速度（含均值/峰值）**、**首字延迟 (TTFT)**，并为最新/累计缓存命中率增加红黄绿分级着色。
  - 「浏览器 & Diff」时间线新增 **`速度 tok/s`** 与 **`缓存命中 %`** 两条曲线，逐轮列表与步骤详情补充单步 `tok/s`、TTFT 与缓存着色标签。
  - 全局洞察会话卡片底部新增 `tok/s · 缓存命中 %` 遥测条。
- **Windows 零侵入透明悬浮条 (`hud/`)**：
  - `hud/telemetry-bridge.mjs`：单常驻后台 Node.js 只读管道进程，按需输出变更 JSON 行，避免周期性创建子进程开销。
  - `hud/composer-hud.ps1`：纯原生 WPF + C# Win32/DWM/DPI 缩放适配 + 无死锁并发队列 + 系统托盘菜单 + 全局快捷键（`Ctrl+Alt+X` 解锁/锁定穿透、`Ctrl+Alt+H` 显隐）+ `%LOCALAPPDATA%\agy-context-xray\hud-config.json` 锚点持久化 + 单实例互斥锁 + `-DryRun` 自动化自检。
  - `hud/start-hud.vbs` / `hud/stop-hud.cmd` / `hud/README.md` 与 `npm run hud` / `npm run hud:stop`。
- **测试覆盖**：新增 `tests/telemetry.test.mjs` 与 `/api/telemetry` 端到端测试，全部 **16/16 单元测试通过**，HUD `-DryRun` 验证通过。

---

## v0.3.0 — 自定义日期选择器、宿主 CSS 变量隔离与布局重构 (2026-12-29)

### 问题定位
- 实机截图发现灰色副标题、坐标轴、未选中标签几乎不可见且卡片对比度偏暗。
- **根因**：Antigravity Desktop 的 `/preload.js` 会在 `<html>` 上通过内联样式注入 shadcn/Tailwind CSS 变量（`--muted` 在 shadcn 中代表深色背景填充 `#26262a` 而非文字色，同时 `--card`/`--border` 也会覆盖样式表里的 `:root` 定义）。
- 中等桌面宽度（~1030px）下第一行 3 列 Bento 过早折行，导致「活跃度」卡片单独占第二行左侧、右侧留白；热力图 `10月` 标签在窄列宽下折成两行。

### 改进内容
- **CSS 变量全量命名空间隔离**：将所有界面色彩/边框/轨道变量重命名为 `--xr-*`（含 SVG 内的 `fill`/`stroke`），彻底避免被宿主内联变量劫持；重新校准黑曜石深色与浅色主题对比度（`--xr-muted: #9ca5b5`，在 `#191c22` 卡片上满足 WCAG AA+）。
- **交互式自定义日期选择器**：
  - 顶栏日期区间升级为可点击按钮，弹出黑曜石月历面板，支持两步框选起止日期、悬停预览、活跃日期蓝点提示、原生起止日期输入框及 9 组快捷预设（今天/昨天/近7天/近14天/近30天/近90天/本月/上月/全部）。
  - 后端 `sidecars/xray/lib/insights.mjs` 增加 DST 安全的本地日期计算、跨多天会话按所选日期切片（保持整数分类总和精确守恒）、超过 62 天长区间自动等距分桶，以及 `全部` 视图自动收敛到最早活跃日期。
- **响应式布局微调**：顶栏紧凑化避免常规宽屏换行；Row 1 三列断点下调至 `940px`，中等宽度（640–939px）下热力图自动通栏消除右侧空洞；修复热力图月份折行；为环形图卡片启用卡片级 Container Queries。
- **测试覆盖**：补充多日会话切片与超 62 天自定义区间分桶单元测试（13/13 通过）。

### 平台边界调研记录（已按需求回退实验改动）
- 调研了能否像 DeepSeek Harness 一样在对话框输入栏（模型选择与权限选择之间）直接内嵌 `tok/s` 与缓存命中率胶囊条。
- 验证结果：Antigravity 官方 Sidecar 插件目前仅开放 `SIDECAR_UI_ENTRYPOINT_AUX_PANE`（右侧辅助栏）与 `SIDECAR_UI_ENTRYPOINT_SIDEBAR`（左侧边栏）两个挂载位，不提供对话输入框工具栏插槽；硬插入输入框需要 `app.asar` 补丁或 CDP 注入，违背本项目“零侵入本体”原则。
- 曾短暂实验右侧伴随面板极简 HUD 方案，最终按用户要求回退至本纯净版本。

---

## v0.2.0 — `dsh-context` 黑曜石 Bento 全局仪表盘重构 (2026-12-29)

### 改进内容
- 参考 `dsh-context`「上下文洞察」视觉体系重构前端：深邃黑曜石卡片表面、宝石色调可视化色板、4 行 Bento 总览架构（6 KPI + 范围用量双轴图 + 活跃度热力图 → Token/耗时双环形图 → 项目/技能/工具/命令 4 维分布条 → 带 60×60 多色迷你环的会话卡片网格）。
- 后端新建跨会话富洞察引擎 `sidecars/xray/lib/insights.mjs`（mtime 缓存 + TTL 懒加载），支持公开 API 参考费率估算、引号感知 Shell 命令分段提取（修复 `node -e "..."` 内 JS 关键字误判）、前向步骤时间差精确计算 `tok/s`、以及日期筛选边界修复。
- 解决无 DB 环境下 256k 默认上限误判 300k+ 长上下文会话的问题（自动向上阶梯推断模型实际窗口上限）。
- 修复「配置审计」手风琴在 2.2s 轮询重绘时折叠的问题（持久化展开状态）。

---

## v0.1.0 — 原生 Sidecar 架构与 6 大模块初版 (2026-12-29)

### 技术选型
- 调研了 `elvisc06/antigravity-context-viewer` 的 `conversations/<uuid>.db` protobuf 解码结构与 `ahmetdotsh/agy-context` 的官方 `SidecarApp` SDK 集成方式。
- 确立严格约束：**零 LLM 调用 / 零额度消耗 / 零 Prompt 注入 / 零 `app.asar` 或 CDP 侵入**。

### 实现内容
- `sidecars/xray/lib/proto.mjs`：纯 JS 零依赖 Protobuf 解析器 + WAL 安全只读 `node:sqlite` 读取器（解码 `gen_metadata`、`executor_metadata`、`trajectory_metadata_blob`）。
- `sidecars/xray/lib/breakdown.mjs`：官方 8 分组标准化、Transcript 回退估算、面积守恒 Squarified Treemap 算法。
- `sidecars/xray/lib/customizations.mjs`：本地只读扫描 Workspace/Global/Plugin Rules、Skills 索引与正文、MCP 延迟/已加载工具 Schema、Custom Agents、Brain Artifacts，及安全 `file://` 白名单。
- `sidecars/xray/lib/analyzer.mjs`：单会话分析器（逐轮 Diff、压缩里程碑、Top 25 高耗工具热点、子代理拓扑、执行泳道）。
- `sidecars/xray/lib/diagnostics.mjs`：纯本地确定性 0–100 健康评分与中英双语优化建议。
- `sidecars/xray/main.mjs`：官方 `SidecarApp` SDK 双入口服务（`/` Aux Pane + `/full` Sidebar）+ `--standalone` 独立预览模式。
- 完整单元测试套件：`tests/proto.test.mjs`、`tests/breakdown.test.mjs`、`tests/analyzer.test.mjs`、`tests/insights.test.mjs`。
