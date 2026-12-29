# 开发过程记录 (Development Log & Changelog)

本文档记录 `agy-context-xray`（Context X-Ray）从调研、架构设计到 UI 迭代与边界验证的完整开发过程。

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
