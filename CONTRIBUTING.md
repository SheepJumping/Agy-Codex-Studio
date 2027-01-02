# Contributing & Development Guide

感谢关注 **Agy-Codex-Studio**！本文档面向源码开发者与贡献者，说明本地构建、测试、开发调试与发布打包流程。

---

## 目录结构

```text
.
├── package.json
├── tsconfig.json
├── vite.config.ts                     # Vite + vite-plugin-singlefile 单文件前端构建配置
├── src/
│   ├── server/                        # MCP Server (Node.js ESM)
│   │   ├── index.ts                   # Stdio 入口、MCP 工具与 ui:// 资源注册
│   │   ├── engine.ts                  # 核心编排引擎（任务队列、审查闭环、熔断、人工干预）
│   │   ├── codex-discovery.ts         # 本机 Codex 配置/模型缓存自动识别（不读取密钥）
│   │   ├── codex-runner.ts            # Codex CLI 进程管理、JSONL 解析、中转站自动降级
│   │   ├── subagent-tracker.ts        # Codex 子代理 L1 编排解析 + L2 rollout 增量追踪
│   │   ├── profiles.ts                # Relay / Official 连接通道持久化管理
│   │   ├── git-evidence.ts            # 真实 Git status/diff 快照与独立校验命令运行器
│   │   ├── workspace-lock.ts          # Git 工作树根互斥、跨实例锁与僵尸锁清理
│   │   ├── prompts.ts                 # 派单与返工 Prompt 组装、Output Schema
│   │   ├── store.ts                   # 原子 JSON 状态持久化与 JSONL 事件流
│   │   └── types.ts                   # 共享领域类型
│   └── ui/                            # 嵌入式 MCP App 前端 (React + @modelcontextprotocol/ext-apps)
│       ├── app.html
│       ├── main.tsx
│       ├── App.tsx
│       ├── plainText.ts               # 大白话文案映射、里程碑与耗时/Token 指标格式化
│       ├── styles.css
│       └── components/
├── plugin/                            # 插件静态模板（不含任何本机路径）
│   ├── plugin.json
│   ├── mcp_config.json                # 使用 ${PLUGIN_ROOT} 和 ${PLUGIN_DATA}
│   ├── README.md
│   ├── assets/logo.svg
│   ├── rules/AGENTS.md
│   └── skills/codex-orchestrator/SKILL.md
├── scripts/
│   ├── install-plugin.mjs             # 同步到本地 Antigravity 全局插件目录调试
│   └── pack-release.mjs               # 生成纯净 GitHub Release 发布包（含隐私防泄漏扫描）
└── test/                              # Node 内置测试套件 + Mock Codex CLI
```

---

## 本地开发命令

> Windows PowerShell 如禁止 `.ps1` 脚本执行，可将命令中的 `npm` 替换为 `npm.cmd`。

```bash
# 1. 安装依赖
npm install

# 2. TypeScript 严格类型检查
npm run typecheck

# 3. 构建单文件前端 (dist/ui/app.html) 与服务端 (dist/server.mjs)
npm run build

# 4. 运行自动化测试（含 MCP 协议握手、闭环返工、熔断、中转站降级与 CODEX_HOME 隔离）
npm test

# 5. 构建并安装到本机 Antigravity 全局插件目录调试
npm run deploy:plugin

# 6. 生成纯净 GitHub Release 发布包（release/agy-codex/ + .zip，自动拦截本机路径/密钥泄漏）
npm run pack:release
```

更新服务端代码并执行 `npm run deploy:plugin` 后，请在 Antigravity 的 **MCP Servers** 设置中重启 `agy-codex_orchestrator` 使新服务端进程生效。

---

## MCP 工具接口一览

采用**极简 3 工具主脑接口**设计（大幅降低上下文 Schema 占用与授权弹窗次数，所有核心动作均支持复合快路径）：

### 主脑可见工具 (`model`)
| 工具名 | 权限注解 | 说明 |
| :--- | :--- | :--- |
| `open_dashboard` | `readOnlyHint: true` | 打开或刷新侧边栏与全局视图工作台（支持 `{}` 空参，Auto 模式免确认） |
| `studio_inspect` | `readOnlyHint: true` | 统一只读查询入口：`wait`（等待轮次）、`review_package`（紧凑审查包）、`list_missions`、`list_profiles`（Auto 模式免确认） |
| `studio_action` | `readOnlyHint: false` | 统一执行与编排入口（**首次仅需授权 1 次即可全自动运行**）：`start_mission`（建任务并可直接派发首步）、`dispatch`、`verify`（跑校验并同次返回紧凑审查包与 Diff）、`review`（审查并自动返工或连发下一步）、`cancel`、`brain_status`、`configure`（模型/强度/通道配置） |

### 轮次与等待契约

1. `start_mission` 带 `instructions` 时默认 `waitSeconds: 0`。取返回的 `missionId` 和 `dispatched` 中的任务、轮次，并行调用 `open_dashboard({ missionId })` 与 `studio_inspect({ action: "wait", missionId, taskId, roundNumber })`。以较新的 `wait` 为准。空参看板不提示等待，无效 ID 返回错误。
2. 未派单返回 `notDispatched: true`，采证结束前 `finished` 保持为 `false`。按轮号查询，避免 R2 覆盖 R1 的结果。`dispatch` 和 `review` 自动派单默认每次使用 45 秒总预算，包含派发耗时。
3. 遵循 `nextAction`。遇到 `wait` 继续等同一轮，`verify` 运行校验，`inspect_failure` 检查失败原因，`ask_user` 请求决策，`stop` 停止，`done` 汇总交付。MCP 无自动唤醒，本会话派发的轮次在运行或采证时严禁结束回合。
4. 只读轮次在 `wait` 完成时直接内联返回剥离末尾 JSON 报告后的完整 Markdown 正文（上限 12,000 字）。多子任务聚焦 `Files Changed This Round` 与自动 `Hygiene Warnings`。提交评审携带 `expectedRoundNumber`，`approved` 需显式覆盖全部 AC 为 `passed: true`（仅 `takenOverByBrain: true` 允许省略）。若返回 `reviewCommitted: true` 和 `dispatchError`，排除冲突后仅重试派单。
5. 同一任务原子占用，派单和校验按 Git 工作树根互斥。共享数据目录的实例遇活锁返回 `workspace_busy`，自动清理僵尸锁。启动时保留有活锁的运行任务，无活锁的遗留轮次恢复为 `interrupted`。只允许 `research`、`browser` 子代理只读并行，禁止并发写文件或修改测试缓存。

### 面板专用工具 (`visibility: ["app"]`)
`app_get_snapshot`、`app_get_round_detail`、`app_cancel_codex`、`app_human_action`、`app_open_workspace`、`app_delete_mission`。删除接口接收 `missionId` 或 `pruneCompleted: true`，批量清理可按 `workspacePath` 限定范围。返回 `deletedIds` 和更新后的 `snapshot`。

## 回归测试与发布（v1.3.0）

测试使用构建后的服务端和临时 mock 工作区。日常修改后先运行 `npm run build` 再运行 `npm test`（当前共 54 项自动化测试，Windows 下同步验证路径大小写互斥）。

- 覆盖验证职责拆分（`executorChecks` / `read-only` 零测试指令）、返工失败日志回灌（脱敏 + 首尾摘录）、AC 完整性强校验、`targetFiles` 与 0-Token 卫生巡检、≤900 字上步交接包、`wait` 120s/150s 与只读全文直出、可选 `failFast`。
- 覆盖失败归因大白话分类、`retry_round` 一键重试与跨通道切换、`takenOverByBrain` 主脑接管结单、Mission 累计总账、本轮增量 Diff 分组，以及历史清理、工作树根锁、L1+L2 子代理追踪。

发布前依次运行 `npm run typecheck`、`npx tsc --noEmit --noUnusedLocals --noUnusedParameters`、`npm run pack:release`、`npm test` 和 `git diff --check`。确认隐私审计通过且生成最新 `release/agy-codex-v*.zip`（旧版压缩包会自动清理）。
