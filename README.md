# Agy-Codex-Studio

**Antigravity 做主脑，Codex CLI 做执行人** —— 面向 Antigravity 的原生双 Agent 协同开发工作台插件（内置实时可视化面板、中转站/官方双通道管理、真实 Diff 与测试独立验收、自动打回返工闭环）。

---

## 为什么做 Agy-Codex-Studio？

同时使用 Antigravity 和 Codex CLI 开发时，最常见的三个痛点：
1. **来回复制粘贴**：需求拆解、改完复查、把 Bug 贴回给 Codex，全靠人工搬运。
2. **黑盒焦虑**：不知道主脑和 Codex 此刻各自卡在哪一步、执行了什么命令、改了哪些文件。
3. **虚假通过与死循环**：Codex 口头说“已修好”但实际测试没过；或者连续修错几轮无限烧 Token。

**Agy-Codex-Studio** 用一套原生插件闭环解决这三个问题：
- **Antigravity（主脑 Brain）**：拆解有序子任务与验收标准 → 派单 → 独立核验真实 `git diff` 与校验命令退出码 → 验收通过或出具结构化审查单打回返工。
- **Codex CLI（执行人 Executor）**：在工作区落地代码，实时流式输出命令与改动，并在验收不通过时按审查单精准修复。
- **实时可视化工作台**：直接嵌入 Antigravity 侧边栏与左侧全局导航栏，双方状态、轮次历史、改动文件一键跳转、人工随时叫停一目了然；内置 **3 轮熔断保护**，防止无限返工。

```mermaid
flowchart LR
    U["用户提出需求"] --> B["Antigravity 主脑\n拆解子任务 + 验收标准"]
    B --> D["派发 Codex 执行\n(Relay / Official 通道)"]
    D --> C["Codex CLI\n修改代码 + 实时事件流"]
    C --> V["独立采证层\n真实 git diff + 测试校验"]
    V --> R["Antigravity 主脑审查\n核对每条验收标准"]
    R -- "通过 (approved)" --> N["自动推进下一子任务 / 完成"]
    R -- "不通过 (changes_requested)" --> CB{"轮次 < 上限?"}
    CB -- "是" --> D2["自动派回 Codex 返工\n(Resume / 自动降级新会话)"]
    D2 --> C
    CB -- "否 (熔断保护)" --> H["暂停并升级人工决策\n(+2轮 / 补充意见 / 强制通过)"]
```

---

## 一、使用前准备

在安装本插件前，请先在终端确认本机已具备以下两个基础环境：

| 依赖 | 最低要求 | 自检命令 |
| :--- | :--- | :--- |
| **Node.js** | v20 及以上 | `node -v` |
| **Codex CLI** | `@openai/codex` 已安装并可用 | `codex --version` |
| **Git**（推荐） | 任意主流版本（用于每轮真实 Diff 采集） | `git --version` |

> 若尚未安装 Codex CLI，可执行 `npm install -g @openai/codex` 并完成登录或中转站配置，确保终端直接运行 `codex` 可正常工作。

---

## 二、安装方式

### 方式 A：下载预构建发布包（推荐，无需编译）
1. 前往本仓库 **Releases** 页面下载最新版的 `agy-codex-*.zip`。
2. 解压后得到 `agy-codex/` 文件夹，将其复制到 Antigravity 全局插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\agy-codex\`
   - **macOS / Linux**：`~/.gemini/config/plugins/agy-codex/`
3. 刷新界面或重启一次 Antigravity，在右侧辅助栏 **`+` 菜单** 和左侧全局导航栏看到 **`Agy-Codex-Studio`** 即安装成功。

### 方式 B：从源码克隆构建安装
```bash
git clone https://github.com/SheepJumping/Agy-Codex-Studio.git
cd Agy-Codex-Studio
npm install
npm run deploy:plugin
```
> **Windows PowerShell 提示**：若系统策略禁止运行 `.ps1` 脚本，请使用 `npm.cmd`（例如 `npm.cmd install` 与 `npm.cmd run deploy:plugin`）或在 CMD 中执行。

---

## 三、零配置通用兼容 & 对话指定模型

Agy-Codex-Studio 采用**零配置通用兼容设计**，不需要在插件界面里维护任何额外开关或配置表单：

1. **自动兼容中转站与官方直连**：
   - 直接继承你本机 Codex CLI 当前生效的配置与登录态（无论你现在用的是第三方中转站，还是 OpenAI / ChatGPT 官方直连，装完即用）；
   - 内置通用兼容层（文本提取交付报告 + 返工续接失败自动无感降级新会话），自动识别中转站名称或官方直连（`ChatGPT 官方直连` / `OpenAI 官方直连`），并在工作台顶栏安静显示 **服务商 · 当前模型 · 模型强度**。
2. **模型与推理强度默认跟随客户端，按需口头指定**：
   - 默认不覆盖模型和推理强度，完全跟随你本机 Codex / ChatGPT 客户端的默认设置；
   - 想临时换模型或调整推理强度时，只需在对话里直接说一句（例如 *“这个任务用 `gpt-5.4` 高强度跑”* 或 *“下一步换 `xhigh` 强度”*），反重力主脑就会自动透传给 Codex。

---

## 四、日常使用指南

### 1. 打开工作台
- 在对话中直接说：**“打开 Agy-Codex-Studio 工作台”**；
- 或点击 Antigravity 右侧辅助栏 **`+`** → **`Agy-Codex-Studio`**；
- 或点击左侧全局导航栏 **`Agy-Codex-Studio`** 浏览。

### 2. 用自然语言发起协同任务
在任意项目工作区直接告诉 Antigravity 你的目标即可，例如：
- *“用 Agy-Codex-Studio 协同实现登录表单校验和单元测试，先拆解任务并打开工作台。”*
- *“把接下来的接口重构通过 Agy-Codex-Studio 交给 Codex 按步骤执行，每步跑完 `npm test` 并由你严格审查。”*
- *“这次任务用 `gpt-5.4` 跑，最大返工轮次设为 4。”*

### 3. 工作台设计亮点（v1.0.0 动效工坊 × 全链路联动）
- **顶部栏与项目上下文细条**：
  - 高对比度自定义任务下拉菜单，展示完整标题、状态、步数与所属项目目录；
  - 右上角柔和状态胶囊自动展示 **服务商 · 当前模型 · 模型强度** 与翠绿状态点；
  - 顶栏下方低存在感的项目细条展示当前**项目路径（点击直达系统资源管理器/Finder）**与对应**耗时 / Token 消耗（含缓存率）**。
- **双 Agent 实时状态卡**：`Antigravity（主脑 Brain）` 与 `Codex CLI（执行人 Executor）` 并排展示，双方状态、当前动作、轮次、耗时、沙箱与子代理数量一目了然。
- **6 站「动物工坊」动态流程条 + 联动详情区**：
  - 6 个紧凑动效工位直观演绎完整闭环：**`1. 规划拆解`（猫头鹰画蓝图）→ `2. 派单交接`（柴犬扛箱出发）→ `3. Codex 制作`（海狸挥锤/转齿轮/火花，支持 `+N 帮手` 子代理角标）→ `4. 独立采证`（质检员跑 Diff 与测试）→ `5. 主脑审查`（猫头鹰放大镜扫描）→ `6. 验收交付 / 打回返工 ↺ / 熔断转人工`**；
  - 顶部横向任务条 + 6 个动效工位 + 下方详情区三层联动：默认自动跟随当前进度，点击任意工位立即切换查看该阶段的专属证据（规划蓝图、派单指令、制作日志、独立校验与 Diff、审查单、交付总览），并支持一键切换「全部原始流」。
- **Codex 子代理 L1 + L2 实时透视**：若 Codex 开启多子代理协同，自动解析 `collab_tool_call`（L1）并增量追踪 `<CODEX_HOME>/sessions/` 下的子代理 rollout 日志（L2），单代理任务保持零打扰；拉起子代理时可展开查看每个子代理的角色、任务、交卷结论以及内部实时命令/改文件操作流。
- **底部人工干预条**：运行中一键 **中止 Codex**，触达熔断上限提供 **+2 轮继续 / 人工强制通过**，随时输入补充要求派回 Codex 或发给反重力主脑。

---

## 五、隐私与安全说明

- **100% 本地运行**：插件不包含任何远端遥测或第三方上报逻辑；所有任务状态、事件流和 Diff 快照仅保存在 Antigravity 为插件分配的本机 `${PLUGIN_DATA}` 目录中。
- **零明文密钥存储**：插件不要求也不落盘你的 API Key，仅复用本机 Codex CLI 登录态、隔离 `CODEX_HOME` 或你在通道中指定的环境变量名。
- **默认沙箱保护**：Codex 默认在 `workspace-write` 沙箱模式下运行，且每个子任务默认受 3 轮熔断上限保护。

---

## 六、常见问题排查（FAQ）

1. **中转站调用报 `400` 或参数不支持？**
   - 插件默认已采用通用兼容模式（关闭 `--output-schema`，且 `exec resume` 失败时自动降级为带全量审查上下文的新会话重跑）。如遇个别极简中转站不支持续接，可直接告诉反重力主脑使用 `fresh_retry` 或通过 `save_codex_profile` 设置 `reworkStrategy: "always_fresh"`。
2. **提示找不到 `codex` 命令？**
   - 确认已全局安装 `@openai/codex` 且终端可运行 `codex --version`。如安装在非标准路径，可设置环境变量 `CODEX_BIN` 指向你的 `codex.js` 或可执行文件。
3. **升级插件版本后新功能没生效？**
   - 覆盖更新插件目录后，在 Antigravity 的 **更多选项 (`...`) → MCP Servers** 中重启 `agy-codex_orchestrator`（或重启 Antigravity）。
4. **目标项目不是 Git 仓库能用吗？**
   - 可以正常运行与审查，但“改动与 Diff”标签页无法自动生成 Git Diff 快照，主脑会结合校验命令和直接读文件完成审查。

---

## 二次开发与贡献

如需本地开发、运行自动化测试或构建纯净发布包，请查阅 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## License

[MIT](./LICENSE)
