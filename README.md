# Context X-Ray (`agy-context-xray`)

面向 **Google Antigravity 桌面 App** 的纯原生、零侵入、零额度消耗 `dsh-context` 风格上下文洞察与透视插件。

## 核心设计原则（零影响 · 零额度）

- **0 LLM 调用 / 0 额外额度**：所有指标均来自本机磁盘只读解析，不发起任何模型请求。
- **0 Prompt 注入开销**：不包含 `rules/`、`skills/`、`mcp_config.json` 或 `hooks.json`，不向对话系统提示词增加任何 Token，也不阻塞 Agent 执行循环。
- **0 客户端修改**：不打 `app.asar` 补丁、不注入 CDP、不劫持代理、不改写 `config.json`；使用 Antigravity 官方 `SidecarApp` SDK 同时注册右侧辅助栏（`AUX_PANE` at `/`）与左侧边栏全屏页（`SIDEBAR` at `/full`）。
- **WAL 安全只读**：读取 `conversations/<uuid>.db` 时严格使用 `{ readOnly: true }`，遇到无 `-shm` 的非空 `-wal` 自动跳过并平滑回退至 `transcript_full.jsonl`，绝不锁定或污染主程序数据库。
- **零外部依赖**：纯 Node.js（>= 22.4，内置 `node:sqlite` 与 `node:test`）+ 原生 HTML/CSS/SVG，无需 `npm install`。

## 功能特性

### 1. 全局上下文洞察（Bento 仪表盘，`/full`）
- **自定义日期选择器**：点击顶栏日期区间打开黑曜石月历弹窗，支持两步框选起止日期、悬停预览、活跃日期蓝点提示、直接日期输入，以及 `今天 / 昨天 / 近 7 天 / 近 14 天 / 近 30 天 / 近 90 天 / 本月 / 上月 / 全部` 快捷预设；跨多天会话自动按所选区间精确切片，超 62 天长区间自动等距分桶。
- **6 项核心 KPI**：全部会话（含子代理数）、Token 消耗与轮次、公开 API 参考预估费用、加权缓存命中率、工具调用次数与耗时、活跃时长与模型调用次数。
- **范围用量双轴柱状图 + 可点击活跃热力图**：Token 与费用双轴对比，点击任意日期或热力图格子直接筛选单日数据。
- **Token 统计 & 耗时统计双环形图**：9 分类 Token 构成 + 6 分类耗时统计与输出速度（`tok/s`），支持图例与扇区双向悬停联动。
- **4 维排名分布卡片**：项目分布、技能加载、工具调用、命令执行（引号感知 Shell 分段解析）。
- **会话卡片列表**：支持搜索、主会话/子代理筛选、按工作区过滤、最近更新/Token 总量/当前上下文排序，每张卡片带多色迷你上下文环形图与底部 `tok/s · 缓存命中 %` 遥测条，点击进入单会话深度透视。

### 2. 单会话深度透视（Session X-Ray，`/`）
- **上下文透视**：优先解码 `conversations/<uuid>.db` 中 `gen_metadata` 的官方 8 分组真值（含毫秒级 protobuf `Duration` `nanos` 耗时解码），支持环形 / 堆叠条 / Squarified Treemap / 10×10 网格四种视图、联动高亮、子项钻取搜索，以及 **输出速度 (`tok/s` 含均值/峰值)、首字延迟 (TTFT)、最新/累计 Prompt Cache 与压缩释放** 6 项核心 KPI。
- **逐轮浏览器 & Diff**：五指标时间线（总占用 / 新增输入 / 输出思考 / **速度 `tok/s`** / **缓存命中 `%`**），支持鼠标滚轮以光标为锚缩放、压缩里程碑标注、逐轮 `+Δ/-Δ`、单步速度与缓存标签、分组 Diff 及 Top 25 高耗工具热点排行。
- **配置审计（Audit）**：区分 Rules / Skills / MCP Schema 的 Active 与 Deferred 体积，量化渐进披露节省的 Token，支持点击直接用 Antigravity 侧栏打开源文件。
- **多 Agent 拓扑与执行泳道**：展示父子 Subagent 协作树与按步骤执行泳道（User / Planner / Tool / Subagent / Compaction / Error）。
- **本地健康诊断**：纯确定性本地规则引擎（0–100 分），支持自定义预警阈值（仅存 `localStorage`）。

### 3. Windows 零侵入对话输入框透明悬浮条（Composer HUD，`hud/`）
- 在不修改 Antigravity 本体（零 `app.asar` 补丁、零 CDP 注入）的前提下，通过 Windows 原生透明置顶 WPF 悬浮条 + 单常驻只读 Node.js 遥测桥接（`hud/telemetry-bridge.mjs`），将 **`tok/s` 输出速度 · 缓存命中率 · 上下文 %（可选）· TTFT（可选）** 精准停靠在输入框「模型选择」右侧与「权限选择」左侧的空位。
- 自动跟踪 Antigravity 窗口位置与 DPI 缩放，切窗/最小化自动隐藏；支持首次拖动与方向键逐像素校准、双击或 `Ctrl+Alt+X` 锁定鼠标穿透（`WS_EX_TRANSPARENT`）、`Ctrl+Alt+H` 显隐切换及系统托盘菜单（无缝透明/胶囊边框、深浅色、中英切换）。
- 详见 [hud/README.md](./hud/README.md)。

## 开发与测试

要求 Node.js >= 22.4：

```bash
npm test
npm run preview
npm run hud      # 启动 Windows 透明悬浮条（或直接双击 hud/start-hud.vbs）
npm run hud:stop # 停止悬浮条
```

## 安装到 Antigravity 桌面 App

将插件目录复制到 `~/.gemini/config/plugins/agy-context-xray/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\agy-context-xray\`），在 Antigravity **Plugins / Customizations** 中启用 **Context X-Ray** 即可使用。

详见 [CHANGELOG.md](./CHANGELOG.md) 查看完整开发演进记录。
