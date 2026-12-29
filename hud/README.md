# Context X-Ray Composer HUD（Windows 零侵入透明悬浮条）

在不修改 Antigravity 本体（无 `app.asar` 补丁、无 CDP 注入、不写 `config.json`、0 LLM 额度消耗）的前提下，通过 Windows 原生透明置顶悬浮条，将实时 **`tok/s` 输出速度**、**缓存命中率** 与 **上下文占用 %** 直接停靠在 Antigravity 对话输入框的「模型选择」与「权限选择」之间。

## 启动方式

- **静默双击启动（推荐，无黑框）**：双击 `hud/start-hud.vbs`
- **命令行启动**：`npm run hud`（或 `powershell -NoProfile -STA -ExecutionPolicy Bypass -File hud/composer-hud.ps1`）
- **停止悬浮条**：右键系统托盘图标选择「退出浮窗」，或运行 `hud/stop-hud.cmd`

## 首次定位与锁定（仅需 5 秒）

1. 首次启动会自动进入 **校准模式**（带蓝色细边框与提示条）。
2. 切到 Antigravity 窗口，把悬浮条拖动到「模型选择（如 `Gemini Neon 极高 ⌄`）」右侧与「权限选择（`🛡 自动 ⌄`）」左侧的空白位置。
   - 支持 **方向键逐像素微调**（`Shift + 方向键` 每次移动 10px）。
3. **双击悬浮条**（或按 `Ctrl+Alt+X` / 右键托盘选择「锁定位置并穿透」）：
   - 自动切换为 **无缝透明融入模式** + **Win32 鼠标穿透（`WS_EX_TRANSPARENT`）**，不抢焦点、不挡点击；
   - 相对 Antigravity 窗口底部中心的锚点会自动保存至 `%LOCALAPPDATA%\agy-context-xray\hud-config.json`，下次启动直接处于锁定状态并随窗口移动缩放、切窗自动隐藏。

## 快捷键与托盘菜单

| 快捷键 / 菜单项 | 功能 |
| :--- | :--- |
| `Ctrl + Alt + X` | 切换 **解锁拖动校准** / **锁定鼠标穿透** |
| `Ctrl + Alt + H` | 切换 **显示** / **隐藏** 悬浮条 |
| 外观样式 | 无缝透明融入（推荐）/ 黑曜石胶囊边框 |
| 跟随模式 | 仅 Antigravity 聚焦时显示（推荐）/ 始终置顶显示 |
| 显示指标 | 开关 **上下文占用 % 迷你环** 与 **首字延迟 TTFT** |
| 主题与语言 | 深色 / 浅色模式，中文 / English |
