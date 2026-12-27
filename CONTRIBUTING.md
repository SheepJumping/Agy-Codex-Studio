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

### 主脑可见工具 (`model`)
| 工具名 | 说明 |
| :--- | :--- |
| `open_dashboard` | 打开或刷新侧边栏与全局视图工作台（支持 `{}` 空参） |
| `create_mission` | 创建协同任务、串行子任务队列、验收标准与校验命令 |
| `update_brain_status` | 更新主脑实时阶段与说明文字 |
| `dispatch_codex` | 异步派发 Codex CLI 执行指定子任务 |
| `wait_for_codex` | 阻塞等待轮次结束并自动采集真实 Git Diff 证据 |
| `run_verification` | 独立运行测试/构建/检查命令并记录退出码与日志 |
| `get_review_package` | 获取审查数据包（验收标准、Diff、校验结果、上轮遗留问题） |
| `submit_review` | 提交审查结论（通过推进队列 / 打回自动返工 / 达上限熔断） |
| `cancel_codex` | 终止运行中的 Codex 进程树 |
| `list_missions` | 查询历史与活跃协同任务 |
| `list_codex_profiles` | 列出所有中转站 / 官方连接通道 |
| `save_codex_profile` | 新增或更新连接通道配置 |
| `set_default_codex_profile` | 切换全局默认通道 |
| `set_codex_model` | 按对话要求指定或清空 Codex 模型与推理强度 |

### 面板专用工具 (`visibility: ["app"]`)
`app_get_snapshot`、`app_get_round_detail`、`app_cancel_codex`、`app_human_action`、`app_open_workspace`。
