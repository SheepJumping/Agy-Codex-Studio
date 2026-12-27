# Agy-Codex-Studio

**Antigravity 做主脑，Codex CLI 做执行人**的双 Agent 协同开发工作台插件。

## 使用前准备
确保本机已安装 **Node.js 20+** 与 **`@openai/codex` CLI**（终端运行 `codex --version` 正常返回即可）。

## 零配置开箱即用
- **自动兼容中转站与官方直连**：直接复用你本机 Codex CLI 当前配置与登录态，内置通用兼容与自动降级机制，无需在工作台重复配置。
- **模型默认跟随客户端**：默认沿用本机 Codex / ChatGPT 客户端模型；如需临时更换模型，直接在对话里告诉 Antigravity（例如 *“这次用 `gpt-5.4` 跑”*）即可。

## 快速上手
1. 在 Antigravity 右侧辅助栏 **`+` 菜单** 或左侧全局导航栏打开 **`Agy-Codex-Studio`**（或直接说 *“打开 Agy-Codex-Studio 工作台”*）。
2. 在任意项目中描述开发目标，例如 *“用 Agy-Codex-Studio 协同完成 XXX，先拆解任务并由你严格审查验收”*。
3. 顶部焦点卡用大白话实时播报进度，所有步骤的文件、Diff、执行记录与测试日志默认折叠，点击即可逐层展开。

## 隐私与安全
所有任务记录与 Diff 快照仅保存在本机插件数据目录（`${PLUGIN_DATA}`），不上传代码，不存储明文 API Key。
