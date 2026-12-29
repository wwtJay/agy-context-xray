# 开发过程记录 (Development Log & Changelog)

本文档记录 `agy-context-xray`（Context X-Ray）从调研、架构设计到 UI 迭代与边界验证的完整开发过程。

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
