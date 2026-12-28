# QingCode Next 开发约定

`AGENTS.md` 与 `CLAUDE.md` 保持全文一致。修改任一文件时，在同一改动中同步另一份，用 `cmp -s AGENTS.md CLAUDE.md` 校验。

先读只读的 [MVP 设计](docs/mvp.md)，再从[路线图](docs/roadmap.md)找到相关任务卡，按范围修改、按验收项验证。MVP 架构、协议和接口以设计为准。文档未明确的细节采用最简单可行方案，交付时注明假设。

## Agent 与客户端适配

- **Codex、Claude、pi**：用户在目标机上安装所选 Agent，并在开始对话前在官方程序中完成登录或提供方配置。QingCode 通过厂商官方公开且适用于当前场景的能力驱动 Agent，允许只读访问目标机上的非鉴权数据，包括直接读取和解析会话文件。先读 [Agent 适配规范](docs/agent-adapters.md)和[能力矩阵](docs/agent-capabilities.md)，合规条款优先。daemon 初始化并中继 Codex，Claude 默认使用官方 Agent SDK，用户可按目标改用官方交互式 CLI，pi 由桥接层转换为共用协议。审批由用户决定，日志禁止输出 token、密码或私钥。
- **按能力适配**：变更对话功能时核对三种 Agent，按 `AGENT_CAPABILITIES` 和目标实际能力决定入口与降级。能力变化同步声明和矩阵，共用逻辑放在 `packages/codex-client`。
- **Claude 集成与认证边界**：终端和终端聊天共用官方 CLI 的 PTY。结构化对话只通过官方 Agent SDK 驱动，用户选择终端或终端聊天的目标不使用。QingCode 可以通过只读 SDK 接口、CLI 的公开事件或直接读取会话文件来展示对话，见 [Agent 适配规范](docs/agent-adapters.md#21-claude-对话模式)。QingCode 可以通过官方接口只读查询必要的认证状态。登录、登出和鉴权配置由用户在目标机的官方程序中处理，QingCode 禁止读取鉴权配置和凭据，也禁止代办任何认证变更。
- **电脑与手机**：共享行为变更时核对桌面主聊、侧聊和手机适用入口，验证受影响的 Agent 与客户端组合。交互按鼠标、键盘或触屏调整，变更记入[双端能力对齐](docs/client-capabilities.md)并注明平台差异。新增手机 RPC 时核对网关白名单。

## 改动从哪里入手

修改消息送达、断线恢复、daemon 升级、Windows 终端或 Android 更新前，先按模块和关键词搜索[事故复盘库](docs/postmortem/README.md)，核对相关回归场景。

桌面请求从 renderer 经 MessagePort 到 backend，再连接目标机上的 daemon。本机和 SSH 目标运行同一份 server。手机通过已配对电脑的网关访问目标。

| 改动内容 | 代码入口 |
| --- | --- |
| backend 与 daemon 之间的帧、请求和事件类型 | `packages/protocol/src`。Codex 官方协议生成物在 `vendor/codex-protocol`，只读。 |
| 目标机上的 Agent 会话 | `packages/server/src` 下的 `codexHost.ts`、`claude/`、`pi/`。能力声明在 `packages/protocol/src/agents.ts`。 |
| 目标机上的文件、Git、终端 | `packages/server/src` 下的 `workspace/` 与 `terminal/`。 |
| 桌面与手机共用的对话状态、额度、RPC | `packages/codex-client/src`。两端共用的消息处理逻辑放在这里。 |
| Electron 进程间调用、SSH、部署 | `apps/desktop/src/shared/backendApi.ts` 定义桌面调用契约；`apps/desktop/src` 下的 `backend/` 负责连接与部署，`main/` 负责原生窗口和 safeStorage，`preload/` 暴露桥接接口。 |
| 桌面界面 | `apps/desktop/src/renderer/src`。文件、Git、终端、设置等功能在 `features/`，布局遵循[桌面 UI 规范](docs/design/ui-shell.md)。 |
| 手机 Web、Android、电脑侧网关 | `apps/mobile/web/src`、`apps/mobile/android`、`apps/desktop/src/backend/mobile`。 |

## 实现约束

- TypeScript strict、ESM、两空格、单引号。分号沿用文件风格，默认省略。中文注释说明原因。纯逻辑与 I/O 分离，Vitest 单测就近放在 `*.test.ts`。
- UI 颜色只用 `@theme` token。可输入控件外框对比度 ≥ 3:1，次要文字 ≥ 4.5:1，详见[对比度规范](docs/design/contrast.md)。
- 电脑和手机界面的控件使用项目图标，禁止用系统或浏览器自带图标。按钮、链接和拖拽手柄沿用箭头光标，操作说明用界面内文案或应用内提示组件。详见[图标与光标规范](docs/design/ui-shell.md#图标与光标)。
- 优先用 Node 内置模块和已装依赖，确有需要时可以新增。用 `pnpm add` 装到实际使用的包，同时提交 `package.json` 和 `pnpm-lock.yaml`，不用 `npm install`。新增前核对许可证、维护状态和安装包体积。以下情况先询问用户：含原生模块或安装脚本、明显增大安装包、需要随 server 部署到目标机、许可证有限制，以及升级 Electron 等核心依赖或修改根配置。
- 旧项目 `D:\code\qingcode` 只读。禁止执行 `git commit`、`git push`、`git checkout`、`git stash`，由总管审查后提交。

- 提交时禁止给 Claude、Cursor、Codex 添加 `Co-authored-by` 署名，保留真实协作者。新克隆在仓库根运行 `git config --local core.hooksPath .githooks` 启用提交消息过滤。

## 开发与验收

以下命令从仓库根运行。桌面联调用 `pnpm dev`，它先构建 server，再启动 Electron。

Windows 桌面端 dev 预览和验收截图默认使用 1920 × 1080 CSS px 的内容视口。更高分辨率也保持 16:9，截图前核对实际视口尺寸。小窗口和高缩放场景按需另测。

移动端 dev 预览和验收截图默认按下表模拟。横屏时视口与截图均交换宽高，设备像素比保持不变。

| 基准设备 | 竖屏内容视口（CSS px） | 模拟设备像素比（DPR） | 竖屏截图（像素） |
| --- | --- | --- | --- |
| 手机 [OPPO Find X9](https://www.oppo.com/cn/smartphones/series-find-x/find-x9/specs/) | 390 × 857 | `1256 / 390` | 1256 × 2760 |
| 平板 [一加 Pad 2 Pro](https://www.ithome.com/0/852/737.htm) | 1200 × 1696 | 2 | 2400 × 3392 |

视口和 DPR 是项目模拟值，截图分辨率按设备屏幕规格确定。截图前核对实际内容视口和 DPR，按设备像素输出并核对图片尺寸。分屏和软键盘场景按需另测。

| 场景 | 命令或验收入口 |
| --- | --- |
| 类型检查 | 桌面用 `pnpm --filter @qn/desktop typecheck`，覆盖 Node 和 Web 两套配置。其他包用 `pnpm exec tsc -p <包路径>/tsconfig.json`。 |
| 定向测试 | `pnpm exec vitest run <改动目录>`。例如手机网关联动可用 `pnpm exec vitest run apps/mobile/web/src apps/desktop/src/backend/mobile`。 |
| 全仓回归 | `pnpm check` 运行各包类型检查和 Vitest。 |
| 平台验收 | 手机 Web 构建用 `pnpm --filter @qn/mobile build:web`。原生改动见 [Android 测试说明](apps/mobile/android/tests/README.md)，Windows 目标见 [Windows 验收说明](docs/windows-acceptance.md)。 |

交付时列出改动文件、实现要点、验证命令及结果、未完成项与假设，以及新增的依赖及理由、需总管处理的跨包接口问题。
