<div align="center">

<img src="./plugin/assets/logo.svg" alt="Agy-Codex-Studio Logo" width="68" height="68" />

# Agy-Codex-Studio

**让 Antigravity 掌舵规划与独立验收，让 Codex CLI 专注落地与精准返工**  
*面向 Antigravity 的原生双 Agent 协同工作台 —— 看得见每一步、验得真每一行、兜得住每一轮*

[![Release](https://img.shields.io/github/v/release/SheepJumping/Agy-Codex-Studio?style=flat-square&color=2866cc)](https://github.com/SheepJumping/Agy-Codex-Studio/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-08704f?style=flat-square)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![MCP App](https://img.shields.io/badge/Antigravity-MCP%20App-6366f1?style=flat-square)](./CONTRIBUTING.md)

[全新工作流](#一为什么需要这种双-agent-工作流) · [界面实拍](#二6-站动效工作流--实拍展示) · [核心特性](#三核心特性一览) · [快速安装](#四快速开始) · [常见问题](#六常见问题)

<br />

<img src="./docs/images/workflow-6-stages.gif" alt="Agy-Codex-Studio 6 站动物工坊动态协作流演示" width="900" />

<sub>▲ 6 站「动物工坊」实时协作流：规划拆解 → 派单交接 → Codex 制作（含子代理帮手）→ 独立采证 → 主脑审查 → 打回返工 / 验收交付</sub>

</div>

---

## 一、为什么需要这种双 Agent 工作流？

同时使用 Antigravity 和 Codex CLI 写代码时，最耗心力的往往不是写代码本身，而是**人与两个 Agent 之间的协调摩擦**：

| 常见痛点 | 传统手工协作 | **Agy-Codex-Studio 闭环工作流** |
| :--- | :--- | :--- |
| **来回搬运上下文** | 拆需求、贴报错、盯进度全靠人工复制粘贴 | **主脑自动拆解与派单**：按序管理子任务队列、验收标准与返工上下文 |
| **执行过程像黑盒** | 不知道此刻谁在干活、跑了什么命令、子代理有没有卡住 | **6 站动效流 + 实时透视**：每个环节可点击联动，连 Codex 子代理内部动作也清晰可见 |
| **口头“已修好”与死循环** | 靠自述放行容易漏测，反复改错无限消耗额度 | **硬证据独立验收 + 3 轮熔断**：只认真实 `git diff` 与校验退出码，达上限自动暂停交由人工拍板 |

---

## 二、6 站动效工作流 × 实拍展示

Agy-Codex-Studio 将整个开发闭环拆解为 **6 个首尾相接的可视化工位**，并与上方的**串行任务条**、下方的**阶段详情区**三层联动——**平时自动跟随当前进度，随时点击任意工位回看对应阶段的完整证据。**

### 1. 主工作台全景：6 站动物工坊 + L1/L2 子代理透视

<img src="./docs/images/workbench-overview.png" alt="Agy-Codex-Studio 暗色主题主工作台全景与 L1/L2 子代理实时追踪" width="100%" />

- **零配置环境感知**：顶栏安静展示自定义任务切换菜单，以及自动识别的 **服务商 · 当前模型 · 推理强度**（中转站与 OpenAI / ChatGPT 官方直连均自动适配）。
- **双 Agent 并排状态卡**：左侧 **Antigravity（主脑 Brain）** 掌管规划、监控与审查，右侧 **Codex CLI（执行人 Executor）** 展示实时动作、轮次、耗时、沙箱模式与活跃子代理数。
- **Codex 子代理 L1 + L2 实时透视**：单代理任务保持零打扰；一旦 Codex 启用多子代理协同，第 3 站海狸工坊自动亮出 **`+N 帮手`** 角标，展开即可查看每个子代理的派发任务、交卷结论，以及从 `<CODEX_HOME>/sessions/` 增量追踪的 **L2 内部命令与改文件流**。

---

### 2. 第 4 站「独立采证」：不信口头汇报，只看真实 Diff 与退出码

<img src="./docs/images/stage-verify-diff.png" alt="第 4 站独立采证：校验命令结果、改动文件与 Unified Diff" width="100%" />

Codex 每完成一轮编码，服务端都会自动在工作区独立采集真实变更，而不是轻信模型自述：
- **独立校验命令**由主脑在采证完成后调用 `verify` 运行，记录 `typecheck`、`test`、`build` 等命令的退出码、耗时与输出日志。
- **真实 Git Diff 快照**：列出全部增删改文件与语法高亮的 Unified Diff，点击文件名可直接在 Antigravity 侧边栏打开代码（全局视图下自动回退至系统文件管理器精准定位）；
- **项目上下文细条**：顶栏下方低调呈现对应项目路径与本轮耗时 / Token 消耗（含缓存命中率），**点击路径即可直开本地项目文件夹**。

---

### 3. 浅色主题 × 第 6 站「打回返工」与熔断保护

<img src="./docs/images/workbench-light-rework.png" alt="浅色主题与第 6 站打回返工闭环、主脑审查单" width="100%" />

- **结构化审查单 + 自动返工**：主脑核对完每条验收标准（`AC-1..N`）后，若发现缺陷会出具带文件、行号与修复要求的审查单，自动触发 `codex exec resume` 派回 Codex 返工（遇到不支持续接的中转站时，自动无感降级为携带完整审查上下文的新会话重跑）。
- **只读审查**发现死代码、无用样式、临时文件或过时文档时，主脑列出明确返工项，交由 Codex 在执行阶段清理。
- **3 轮熔断与人工随时接管**：同一子任务默认最多自动返工 3 轮，触发上限立即暂停并交由你决定 **「+2 轮继续」**、**「补充意见派回修改」** 或 **「人工强制通过」**；原生适配 Antigravity 深色与浅色主题。

---

## 三、核心特性一览

### v1.3.0 更新

- **增量审查与自动卫生巡检**　多子任务串联时，采证与审查包聚焦 `Files Changed This Round` 本轮增量改动，不再把前置未改动脏文件滚雪球塞爆 Diff；看板右侧同步将前置未改文件折叠分组。支持 `targetFiles` 软范围提示，并自动执行 0-Token 卫生巡检（越界改动提醒、新增冲突标记、`git diff --check` 空白异常、临时文件残留）。
- **更少返工、更省 Token 的编排契约**　拆分执行人定向自检（`executorChecks`）与主脑独立验证（`verificationCommands`），只读模式不注入测试命令；打回返工自动回灌上一轮仍失败的验证首尾关键日志（脱敏并标注为不可信诊断数据）；多子任务自动附带最近已批准前置任务的限长交接包（≤900 字）；批准前强制校验全部 AC 均显式通过（防漏审）；`verify` 支持可选 `failFast: true` 早停。
- **长等待防超时与只读快路径**　`wait` 默认 120s（上限 150s，避开宿主 3 分钟硬超时）并支持 MCP 进度心跳、紧凑进度轨迹与精确续等参数；只读评审零改动毫秒级跳过 Diff 扫描，完成时在 `wait` 中直接内联完整 Markdown 评审正文（自动剥离末尾重复的 JSON 报告块）；实时流中的 `Editing:` 自动清洗为工作区相对路径。
- **容灾恢复、失败归因与成本总账**　看板对 403 余额不足、401 鉴权失效、429 限流、404 模型不可用、502/503 网络波动等报错给出大白话原因与处理建议；失败/中断轮次支持一键 **「重试本轮」** 及 **「切备用通道重试」**（自动扩轮、跨通道自动走新会话）；支持主脑接管失败任务并体面结单（`takenOverByBrain: true`，看板显式标示「主脑接管」）；多轮/多任务顶栏同步展示 Mission 累计总耗时与累计 Token 消耗（含总缓存命中率）。

### v1.2.0 更新

- **执行记录**　子代理的 `exec` 计入命令次数，命令列表省略外壳前缀。派发和协作消息显示中文摘要，Fernet 密文会被遮蔽。
- **采证与诊断**　尚无 `HEAD` 时，按轮前快照筛出新增或变动的未跟踪文件。模型返回 404 时停止自动重试，并列出本机缓存中的候选模型。Official 通道未指定 `baseUrl` 时会清除子进程继承的 `OPENAI_BASE_URL`。
- **历史任务**　可按项目筛选、搜索任务名或目录名，逐条删除或批量清理已完成和已中止的任务。新建任务时默认跨项目保留最近 60 条此类记录，设置 `AGY_CODEX_MAX_MISSIONS` 可调整上限。
- **运行与验收**　事件流增量读取，看板按运行状态调整轮询频率，页面隐藏时暂停。长时间静默、耗时或 Token 消耗较高时显示提醒。第 4、6 站可阅读只读评审正文，一键定位项目内的成果图。

### 派单与审查

- **首单立即打开看板。** 主脑并行打开指定任务的看板并等待该轮，状态冲突时以较新的等待结果为准。后续派单和审查自动续派默认每次共用 45 秒预算。MCP 不会自动唤醒，`nextAction: "wait"` 时须继续等待，直到执行和采证结束。
- **按轮次验收。** 未派单不会误报完成。返工开始后仍可单独查上一轮。只读审查包缺少结构化摘要时，在 `Codex Response` 中展示 Codex 回复正文。
- **同一工作树串行执行。** 派单和校验共用 Git 工作树根锁。共享数据目录的多个窗口会保留活锁并自动清理僵尸锁。遇到 `workspace_busy` 时等待占用者释放。并行子代理仅限只读研究或浏览，禁止并发写文件或更改测试缓存。

| 维度 | 能力说明 |
| :--- | :--- |
| **极简 3 工具 × 省 Token** | 主脑侧收敛为 3 个工具（2 个只读自动放行 + 1 个统一执行入口），**全电脑只需点 1 次「始终允许」即可全自动**；复合快路径 + 紧凑 Markdown 审查包减少 50%+ 轮次与 Token 消耗 |
| **零配置通用兼容** | 自动读取本机 Codex CLI 配置与登录态，自动区分中转站名称与官方直连（`ChatGPT 官方直连` / `OpenAI 官方直连`），无需在面板维护复杂通道表单 |
| **口头指定模型与强度** | 默认完全跟随本机 Codex / ChatGPT 客户端设置；想临时切换时直接在对话中说明（如 *“用 `gpt-5.4` 高强度跑”*），主脑自动透传 |
| **6 站联动交互** | 串行任务条 → 6 站动效工位 → 阶段证据详情三层联动，支持「跟随当前进度」与「全部原始流」一键切换 |
| **L1 + L2 子代理透视** | 同时解析父进程 `collab_tool_call`（L1）并增量读取子代理 rollout 会话日志（L2），严格脱敏不暴露本机路径 |
| **跨平台本地直开** | 一键在 Windows 资源管理器 / macOS Finder / Linux 文件管理器中打开项目目录或定位单个改动文件 |
| **默认沙箱与安全护栏** | Codex 默认运行于 `workspace-write` 沙箱，支持随时一键中止进程树与 3 轮自动熔断 |

---

## 四、快速开始

### 环境要求

确认终端可正常执行以下三项即可：

- **Node.js `20+`**（`node -v`）
- **Codex CLI `@openai/codex`**（`codex --version`，已完成官方登录或中转站配置）
- **Git**（推荐，用于自动采集每轮真实 Diff 快照）

### 安装方式

#### 方式 A：下载预构建发布包（推荐，30 秒装完）
1. 前往 [**Releases 页面**](https://github.com/SheepJumping/Agy-Codex-Studio/releases/latest) 下载最新的 `agy-codex-v*.zip`；
2. 解压得到 `agy-codex/` 文件夹，复制到 Antigravity 全局插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\agy-codex\`
   - **macOS / Linux**：`~/.gemini/config/plugins/agy-codex/`
3. 刷新或重启 Antigravity，在右侧辅助栏 **`+` 菜单** 或左侧全局导航栏看到 **`Agy-Codex-Studio`** 即安装成功。

#### 方式 B：从源码构建安装
```bash
git clone https://github.com/SheepJumping/Agy-Codex-Studio.git
cd Agy-Codex-Studio
npm install
npm run deploy:plugin
```
> **Windows PowerShell 提示**：若系统策略限制 `.ps1` 执行，可将 `npm` 替换为 `npm.cmd`（如 `npm.cmd install`、`npm.cmd run deploy:plugin`）。

### 一次授权，全程全自动（无需额外配置）

插件采用**极简 3 工具架构**：只读工具（`open_dashboard`、`studio_inspect`）均标注标准 `readOnlyHint: true`，在 Antigravity **Auto 模式**下直接免确认放行；全部写入与执行动作收敛在唯一的 `studio_action` 入口中——**首次弹窗选择「是，并始终允许」一次后，后续建任务、派单、校验、打回返工、切换模型全程 0 弹窗全自动运行**。

> 如你使用自定义权限模式，也可在 **Settings → Permissions → MCP tools → Add → Allow** 中直接添加 `agy-codex_orchestrator/*`。

### 对话示例

打开任意项目，直接用自然语言告诉 Antigravity 即可自动启动整套工作流：

```text
用 Agy-Codex-Studio 协同实现支付回调验签与单元测试，先拆解任务并打开可视化工作台。
```

```text
把接下来的接口重构通过 Agy-Codex-Studio 交给 Codex 按步骤执行，每步跑完 npm test 并由你严格审查验收。
```

```text
这次任务用 gpt-5.4 高强度跑，最大返工轮次设为 4。
```

---

## 五、隐私与安全承诺

- **100% 本地运行**：无任何远端遥测、统计上报或第三方中转服务器；任务记录与 Diff 快照仅保存在 Antigravity 分配的本机 `${PLUGIN_DATA}` 目录。
- **零明文密钥读取**：插件不要求、不存储也不读取你的 API Key 明文，仅复用本机 Codex CLI 登录态或配置好的环境隔离。
- **开源发布前自动脱敏扫描**：每次打包发布均经过自动化隐私审计脚本校验，严格拦截本机路径与密钥片段。

---

## 六、常见问题

<details>
<summary><strong>1. 中转站调用报 400 或不支持部分参数怎么办？</strong></summary>

默认中转站模式关闭 `--output-schema`。若中转站不支持 `exec resume`，插件会携带审查上下文新建会话重试。遇到模型不可用、限流、认证或网络错误时，请先检查模型和通道配置，再决定是否重试。缓存列表仅供参考，实际可用性取决于当前通道。
</details>

<details>
<summary><strong>2. 提示找不到 <code>codex</code> 命令？</strong></summary>

请确认已安装 `@openai/codex`（或在 Windows/macOS 已安装 Codex 桌面客户端，插件也会自动探测桌面版内置 `codex` 可执行文件）。如安装在自定义目录，可设置环境变量 `CODEX_BIN` 指向可执行文件路径。
</details>

<details>
<summary><strong>3. 升级插件版本后界面或服务端没刷新？</strong></summary>

覆盖更新插件目录后，在 Antigravity 的 **更多选项 (`...`) → MCP Servers** 中重启 `agy-codex_orchestrator`（若正在看左侧全局页面，切换一次侧栏标签再切回即可加载最新前端）。
</details>

<details>
<summary><strong>4. 目标项目不是 Git 仓库能用吗？</strong></summary>

可以正常运行与验收。非 Git 目录下无法自动生成 Diff 快照，反重力主脑会结合独立校验命令输出与直接读取文件完成审查。
</details>

---

## 二次开发与贡献

欢迎提 Issue 与 PR！本地开发命令、目录结构与 MCP 工具接口说明请查阅 [**CONTRIBUTING.md**](./CONTRIBUTING.md)。

## License

[MIT](./LICENSE) © SheepJumping
