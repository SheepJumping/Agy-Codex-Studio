# Agy-Codex-Studio

**Antigravity 做主脑，Codex CLI 做执行人**的双 Agent 协同开发工作台插件。

## 使用前准备
确保本机已安装 **Node.js 20+** 与 **`@openai/codex` CLI**（终端运行 `codex --version` 正常返回即可）。

## 快速上手
1. 打开工作台：在 Antigravity 右侧辅助栏 **`+` 菜单** 或左侧全局导航栏点击 **`Agy-Codex-Studio`**（或在对话里直接说 *“打开 Agy-Codex-Studio 工作台”*）。
2. 发起任务：在任意项目中直接说 *“用 Agy-Codex-Studio 协同完成 XXX，先拆解任务并由你严格审查验收”*。
3. 全流程可视与可控：
   - 顶部卡片实时显示 **Antigravity 主脑** 与 **Codex 执行人** 当前动态；
   - 点击 **「改动与 Diff」** 中的任意文件名可直接跳转到代码；
   - 验收不通过时主脑会自动出具审查单派回 Codex 返工（默认最多 3 轮，超限熔断转人工）；
   - 可随时通过底部控制栏 **中止 Codex**、追加意见派回、**+2 轮继续** 或 **人工强制通过**。

## 中转站 & 官方双通道配置
点击工作台顶部 **「通道」** 按钮可随时切换：
- **中转站兼容模式 (`relay-compat`，默认)**：关闭 `--output-schema`，并在 `exec resume` 不受支持时自动无感降级为带全量审查上下文的新会话。
- **官方账号模式 (`official`)**：开启完整结构化输出与原生会话续接。
- **双账号零冲突共存**：用独立 `CODEX_HOME` 为官方账号登录一次（Windows：`set CODEX_HOME=%USERPROFILE%\.codex-official && codex login`；macOS/Linux：`CODEX_HOME=~/.codex-official codex login`），然后在“官方账号模式”编辑页填入 `~/.codex-official` 即可一键切换。

## 隐私与安全
所有任务记录、Diff 快照和通道配置仅存储在 Antigravity 为本机分配的插件数据目录（`${PLUGIN_DATA}`）中，不上传代码，不存储明文 API Key。
