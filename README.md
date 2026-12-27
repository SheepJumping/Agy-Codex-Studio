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

## 三、通道配置（中转站 & 官方账号）

Agy-Codex-Studio 原生支持 **第三方中转站（Relay）** 与 **OpenAI 官方购买登录（Official）** 两种模式，安装后打开工作台、点击顶部 **「通道」** 按钮即可随时管理。

### 场景 1：目前只用中转站（零配置，开箱即用）
- 插件默认启用 **`中转站兼容模式 (relay-compat)`**。
- 只要你本机默认 `~/.codex` 已配好中转站，无需任何额外配置即可直接开始协同。
- 该模式默认关闭部分中转站不兼容的 `--output-schema`（自动改用 Markdown JSON 代码块解析交付报告），且在 `codex exec resume` 失败时**自动无感降级**为带全量审查上下文的新会话（`fresh_retry`）。

### 场景 2：只用 OpenAI 官方购买登录
- 点击工作台顶部 **「通道」** → 找到 **`官方账号模式 (official)`** → 点击 **「设为默认」** 即可。
- 官方模式默认开启完整的 `--output-schema` 结构化交付与原生 `exec resume` 会话续接。

### 场景 3：同时拥有中转站 + 官方账号（双账号零冲突共存）
推荐使用独立 `CODEX_HOME` 目录将官方 OAuth 登录态与中转站配置彻底隔离：

1. 在终端为官方账号单独执行一次登录（不会覆盖原有 `~/.codex`）：
   - **Windows (CMD)**：
     ```bat
     set CODEX_HOME=%USERPROFILE%\.codex-official && codex login
     ```
   - **Windows (PowerShell)**：
     ```powershell
     $env:CODEX_HOME = "$env:USERPROFILE\.codex-official"; codex.cmd login
     ```
   - **macOS / Linux**：
     ```bash
     CODEX_HOME=~/.codex-official codex login
     ```
2. 在 **Agy-Codex-Studio** 工作台点击顶部 **「通道」** → 编辑 **「官方账号模式 (Official)」** → 在 **独立 `CODEX_HOME` 目录** 中填入 `~/.codex-official` 并保存。
3. 此后可在弹窗内一键切换 **全局默认通道**，或点击 **「用于当前任务」** 让指定任务单独走官方通道。

---

## 四、日常使用指南

### 1. 打开工作台
- 在对话中直接说：**“打开 Agy-Codex-Studio 工作台”**；
- 或点击 Antigravity 右侧辅助栏 **`+`** → **`Agy-Codex-Studio`**；
- 或点击左侧全局导航栏 **`Agy-Codex-Studio`** 以宽屏双栏视图查看。

### 2. 用自然语言发起协同任务
在任意项目工作区直接告诉 Antigravity 你的目标即可，例如：
- *“用 Agy-Codex-Studio 协同实现登录表单校验和单元测试，先拆解任务并打开工作台。”*
- *“把接下来的接口重构通过 Agy-Codex-Studio 交给 Codex 按步骤执行，每步跑完 `npm test` 并由你严格审查。”*
- *“这个任务切到 official 官方通道来跑，最大返工轮次设为 4。”*

### 3. 工作台核心区域一眼看懂
- **顶部双 Agent 卡片**：左侧实时显示 **Antigravity（主脑）** 当前阶段（规划 / 派发 / 审查 / 等待人工 / 完成），右侧实时显示 **Codex CLI（执行人）** 当前通道、轮次、耗时及正在执行的命令/编辑的文件。
- **6 阶段流转条**：`规划 → 派单 → Codex 执行 → 证据采集 → 主脑审查 → 通过 / 打回 / 熔断`。
- **任务队列与轮次对比**：支持在多个有序子任务以及 `R1 / R2 / R3` 轮次间自由切换，对比每一轮的问题与修复结果。
- **三大详情标签**：
  - **实时动态**：双方操作与校验器的混合事件流，支持按角色过滤与展开命令输出；
  - **改动与 Diff**：真实文件改动统计，**点击任意文件名可直接用 Antigravity 打开该文件**，下方同步展示 Unified Diff；
  - **验收与审查**：逐条验收标准 `PASS / FAIL`、主脑按 `BLOCKER / MAJOR / MINOR` 分级的问题清单与独立校验命令日志。
- **底部人工干预栏**：支持随时 **中止 Codex**、触发熔断后 **+2 轮继续**、填写补充要求 **派回 Codex 修改**、**人工强制通过** 以及在对话视图中 **发给主脑**。

---

## 五、隐私与安全说明

- **100% 本地运行**：插件不包含任何远端遥测或第三方上报逻辑；所有任务状态、事件流和 Diff 快照仅保存在 Antigravity 为插件分配的本机 `${PLUGIN_DATA}` 目录中。
- **零明文密钥存储**：插件不要求也不落盘你的 API Key，仅复用本机 Codex CLI 登录态、隔离 `CODEX_HOME` 或你在通道中指定的环境变量名。
- **默认沙箱保护**：Codex 默认在 `workspace-write` 沙箱模式下运行，且每个子任务默认受 3 轮熔断上限保护。

---

## 六、常见问题排查（FAQ）

1. **中转站调用报 `400` 或参数不支持？**
   - 请确认工作台顶部已选中 **`中转站兼容模式 (relay-compat)`**（`--output-schema` 为关闭状态）。如果该中转站同样不支持 `exec resume`，可在通道编辑中将返工策略改为 **`每次返工都开新会话 (always_fresh)`**。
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
