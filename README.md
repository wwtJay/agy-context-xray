# Context X-Ray (`agy-context-xray`)

面向 **Google Antigravity 桌面 App** 的本地、零额度上下文洞察插件。除 `dsh-context` 风格的全局洞察仪表盘与单会话透视外，v1.1.x 起在**原生聊天输入框正下方**直接嵌入一条极简状态条，只显示两项指标：

```text
⚡ 153 tok/s   │   缓存命中 94%
```

## 核心设计原则

- **0 LLM 调用 / 0 额外额度**：所有指标均来自本机只读数据（`conversations/<uuid>.db`、`transcript_full.jsonl` 与宿主本机语言服务的生成元数据），不发起模型请求。
- **0 Prompt 注入开销**：不包含 `rules/`、`skills/`、`mcp_config.json` 或 `hooks.json`，不向对话系统提示词增加任何 Token，也不阻塞 Agent 执行循环。
- **持久化回环 CDP 启动补丁（v1.1.1）**：Antigravity 只有在带 `--remote-debugging-port=0` 启动时才会写入 `DevToolsActivePort`；普通重启（直接启动 exe、Windows 搜索、开机自启等不带该参数）会让调试端口消失。`tools/enable-host-cdp.mjs` 会在 `resources/app.asar` 的 `dist/main.js` 开头幂等追加约 480 字节启动引导：若未指定 `remote-debugging-port`，则以 `remote-debugging-port=0` + `remote-debugging-address=127.0.0.1` 启动。其余 packed 文件保持原相对字节不变；首次修改前自动备份为 `resources/app.asar.pre-xray.bak`，可用 `npm run host:restore-asar` 还原。状态条 DOM 仍只在运行时注入，不修改语言服务/数据库。Antigravity 升级覆盖 `app.asar` 后需重新执行一次 `npm run host:enable-cdp`。
- **WAL 安全只读**：读取 `conversations/<uuid>.db` 时严格使用 `{ readOnly: true }`，遇到无 `-shm` 的非空 `-wal` 自动跳过并平滑回退至 `transcript_full.jsonl`，绝不锁定或污染主程序数据库。
- **零外部依赖**：纯 Node.js（>= 22.4，内置 `node:sqlite`、`node:test` 与全局 `WebSocket`）+ 原生 HTML/CSS/SVG，无需 `npm install`。

## 功能特性

### 0. 原生输入框下方状态条（v1.1.x）

- **挂载位置**：直接插入原生输入框 `.surface-composer` 的正下方（仍在 `[data-testid="agent-input-box"]` 内、与输入框同宽居中），不占用 Context X-Ray 侧栏，不改变原生输入框结构与快捷键。
- **仅显示两项**：
  - **Token 速度**：最近一次生成 `outputTokens / streamingDuration`（含思考与正文输出），`>= 100` 取整，`< 100` 保留 1 位小数，单位 `tok/s`。悬停可看输出 Token、流式耗时、首字延迟（TTFT）与模型名。
  - **缓存命中率**：当前会话累计加权 `ΣcacheReadTokens / Σ(inputTokens + cacheWriteTokens + cacheReadTokens)`（不含输出 Token），1 位小数并去掉多余的 `.0`；悬停可看缓存读取量、总输入量与调用次数。
- **数据来源**：侧车通过本机语言服务的只读 `GetCascadeTrajectoryGeneratorMetadata` 取得每条生成记录的 `usage`、`timeToFirstToken`、`streamingDuration`。首次加载会话时取得完整累计，之后每 `650ms` 只增量拉取末尾与新增记录；若运行中元数据携带中间 `outputTokens`，会自动用增量 EMA 估算实时速度，完成后再以精确 `outputTokens / streamingDuration` 替换。
- **运行时注入与自愈**：从 `DevToolsActivePort` 发现宿主主窗口，经本机回环 CDP 注入 `sidecars/xray/host/composer-bar.js` 并推送轻量快照；注入脚本以 650ms 轻量心跳检查挂载点，在 React 重建输入框时自动重新挂载，页面刷新或宿主重启后由桥接进程自动重新注入。CDP 目标仅接受回环地址、与 `DevToolsActivePort` 同端口、`/devtools/page/...` 路径。
- **显隐与清理**：
  - 原生 Sidecar 模式下自动随 Context X-Ray 启动；
  - `npm run bridge:attach`：立即启动/重新启用独立桥接进程（安装新版后无需重启即可生效）；
  - `npm run bridge:status`：同时打印桥接状态与宿主 DOM 中的实际状态条；
  - `npm run bridge:detach`：写入禁用标记并立即移除已注入的 DOM 状态条；下次 `attach` 恢复；
  - 也可设置环境变量 `XRAY_COMPOSER_BAR=0` 禁止侧车自动启动桥接。
  - 首次安装或 Antigravity 升级后执行 `npm run host:enable-cdp`（需先完全退出 Antigravity），之后无论以何种方式重启 Antigravity 都会自动写入 `DevToolsActivePort` 并由 Sidecar 自动挂载状态条。

### 1. 全局上下文洞察（Bento 仪表盘，`/full`）

- **自定义日期选择器**：点击顶栏日期区间打开黑曜石月历弹窗，支持两步框选起止日期、悬停预览、活跃日期蓝点提示、直接日期输入，以及 `今天 / 昨天 / 近 7 天 / 近 14 天 / 近 30 天 / 近 90 天 / 本月 / 上月 / 全部` 快捷预设；跨多天会话自动按所选区间精确切片，超 62 天长区间自动等距分桶。
- **6 项核心 KPI**：全部会话（含子代理数）、Token 消耗与轮次、公开 API 参考预估费用、加权缓存命中率、工具调用次数与耗时、活跃时长与模型调用次数。
- **范围用量双轴柱状图 + 可点击活跃热力图**：Token 与费用双轴对比，点击任意日期或热力图格子直接筛选单日数据。
- **Token 统计 & 耗时统计双环形图**：9 分类 Token 构成 + 6 分类耗时统计与输出速度（`tok/s`），支持图例与扇区双向悬停联动。
- **4 维排名分布卡片**：项目分布、技能加载、工具调用、命令执行（引号感知 Shell 分段解析）。
- **会话卡片列表**：支持搜索、主会话/子代理筛选、按工作区过滤、最近更新/Token 总量/当前上下文排序，每张卡片带多色迷你上下文环形图，点击进入单会话深度透视。

### 2. 单会话深度透视（Session X-Ray，`/`）

- **上下文透视**：优先解码 `conversations/<uuid>.db` 中 `gen_metadata` 的官方 8 分组真值，支持环形 / 堆叠条 / Squarified Treemap / 10×10 网格四种视图、联动高亮、子项钻取搜索、Prompt Cache 与压缩释放统计。
- **逐轮浏览器 & Diff**：三指标时间线（总占用 / 新增输入 / 输出思考），支持鼠标滚轮以光标为锚缩放、压缩里程碑标注、逐轮 `+Δ/-Δ` 与分组 Diff、Top 25 高耗工具热点排行。
- **配置审计（Audit）**：区分 Rules / Skills / MCP Schema 的 Active 与 Deferred 体积，量化渐进披露节省的 Token，支持点击直接用 Antigravity 侧栏打开源文件。
- **多 Agent 拓扑与执行泳道**：展示父子 Subagent 协作树与按步骤执行泳道（User / Planner / Tool / Subagent / Compaction / Error）。
- **本地健康诊断**：纯确定性本地规则引擎（0–100 分），支持自定义预警阈值（仅存 `localStorage`）。

## 开发与测试

要求 Node.js >= 22.4：

```bash
npm test
npm run preview
npm run bridge:status
npm run bridge:attach
npm run bridge:detach
npm run host:check-cdp
npm run host:enable-cdp
npm run host:restore-asar
```

桥接状态与快照保存在 `~/.gemini/antigravity/sidecar_data/agy-context-xray/xray/composer-bridge.{lock,status}.json`（只含 PID、目标会话、速度/缓存摘要，不含任何 Token 或凭据）。

## 重启后状态条消失的排查

1. 运行 `npm run host:check-cdp`。若 `patched: false`，说明当前 `app.asar` 未带持久化调试端口引导（常见于 Antigravity 自动升级覆盖了 `app.asar`，或使用了未加参数的普通启动方式）。
2. 完全退出 Antigravity（包括系统托盘），运行 `npm run host:enable-cdp`，再正常启动 Antigravity 即可；之后无需再带参数或手动 `attach`。
3. 运行 `npm run bridge:status` 确认 `lock.kind` 与 `status.phase`；正常应为 `sidecar` / `injected`，且 `probe.targets[].bars[]` 有 `speed` 与 `cache` 字段。
4. 若曾执行过 `bridge:detach`，运行 `npm run bridge:attach` 清除禁用标记并恢复。

## 安装到 Antigravity 桌面 App

将插件目录复制到 `~/.gemini/config/plugins/agy-context-xray/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\agy-context-xray\`），在 Antigravity **Plugins / Customizations** 中启用 **Context X-Ray**。Native Sidecar 模式会自动启动输入框下方状态条；若宿主正在运行旧版侧车，可先执行一次 `node sidecars/xray/composer-bridge-cli.mjs attach` 热启用，完整重启 Antigravity 后则由新版侧车自动接管。

详见 [CHANGELOG.md](./CHANGELOG.md) 查看完整开发演进记录。
