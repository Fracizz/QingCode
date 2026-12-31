# T23 设置界面（集成说明）

## 集成点

`features/settings/index.ts` 导出：

| 导出 | 用途 |
|---|---|
| `useSettings` / `useSetting(selector)` | zustand 设置 store（加载、乐观更新、失败回滚） |
| `openSettings(section?)` / `closeSettings()` / `useSettingsDialog()` | 全局开关状态，供侧栏齿轮按钮与 `Ctrl+,` 快捷键调用 |
| `SETTINGS_SECTIONS` / `filterSettings` | 分类与搜索逻辑（纯函数，已单测） |
| `defaultAppSettings` / `mergeAppSettings` / `agentPrefs` | 默认值、白名单合并、按目标取 Agent 偏好 |

宿主在标题栏下方按需加载设置页。工作区在设置打开期间保持挂载：

```tsx
import { lazy, Suspense } from 'react'
import { useSettingsDialog } from './features/settings'
import { Spinner } from './components/ui'
import type { SshTarget } from '../../shared/backendApi'

const SettingsPage = lazy(() => import('./features/settings/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage })))
const settingsOpen = useSettingsDialog((state) => state.open)
{settingsOpen && (
  <Suspense fallback={<Spinner />}>
    <SettingsPage
      onAddTarget={openAddTarget}
      onConnectTarget={requestConnect}
      onEditTarget={(target: SshTarget) => setTargetForm({ open: true, editing: target })}
      onRemoveTarget={(id) => void useTargets.getState().remove(id)}
    />
  </Suspense>
)}
```

`onAddTarget`、`onConnectTarget`、`onEditTarget` 和 `onRemoveTarget` 是可选回调。传入回调后显示相应操作，新增与编辑表单、SSH 认证和删除操作由宿主处理。
调用 `openSettings(section?)` 可以直接打开指定分类。顶部搜索框按设置标题和关键词匹配。

## 数据形状（`apps/desktop/src/shared/backendApi.ts` 追加）

```ts
type SettingsSendKey = 'enter' | 'ctrlEnter'
type SettingsDensity = 'comfortable' | 'compact'
type SettingsAgentKind = 'codex' | 'claude' | 'pi'
type AgentPrefs = { enabled: boolean; path?: string; configDir?: string }
type AppSettings = {
  general: { sendKey; restoreLastTargetOnStartup: boolean; density: SettingsDensity }
  agents: { [targetId]: { codex?: AgentPrefs; claude?: AgentPrefs; pi?: AgentPrefs } }
  defaultAgents: Partial<Record<string, SettingsAgentKind>>
}
type AppSettingsPatch = {
  general?: Partial<...>
  agents?: { [targetId]: { [agent]?: Partial<AgentPrefs> } }
  defaultAgents?: Partial<Record<string, SettingsAgentKind | null>>
}
```

- 文件：`userData/settings.json`（原子写入，权限 0600；损坏或 JSON 解析失败回退默认值）。
- backend 方法：`settings.get → AppSettings`、`settings.save(partial) → AppSettings`（深合并 + 白名单，未知字段丢弃）、`app.info → { name, version }`（版本来自 `backendConfig.appVersion`）。注册在 `backend/registerSettings.ts`，`backend/index.ts` 只加了一行调用。
- `path` 为空字符串表示清空；`configDir` 只对 Codex（`CODEX_HOME`）/ Claude（`CLAUDE_CONFIG_DIR`）保存，pi 不接受。只存路径字符串，不读取其中内容、不做自动切换/轮换（合规 §3.2）。
- 纯逻辑在 `backend/settings/appSettings.ts` 与 `renderer/features/settings/settingsModel.ts` 各有一份（形状与语义一致）：renderer 不打包 backend 的 Node IO，故刻意不共享文件；改字段需同步两处与 `shared/backendApi.ts`。

## 各设置的消费方（需总管接入）

| 设置 | 消费方式 |
|---|---|
| `general.sendKey` | 输入框 `Composer` 决定 Enter / Ctrl+Enter 的发送与换行行为 |
| `general.restoreLastTargetOnStartup` | 桌面启动时默认打开本机。开启此项后，切换到上次使用的远程目标。退出前正在看的对话位于会自动连接的 SSH 主机时，无论此项是否开启都会切过去并打开对话。关闭了自动连接的 SSH 主机跳过恢复。此项默认关闭 |
| `defaultAgents[targetId]` | 「设置 → 智能体」和草稿输入框共用同一份默认选项。补丁传 `null` 恢复该目标的自动选择。手机通过 `mobile.agents` 读取 |
| `general.density` | 写入 `html[data-density="comfortable"\|"compact"]`，**只提供 token 钩子**；具体间距/字号覆盖写在 `styles.css`（本卡不改）。store 在 `load()` 与 `update()` 时自动设置 |
| `agents[targetId][agent].enabled` | 新建会话的 Agent 选择器过滤：关闭后不出现 |
| `agents[...].path` | 传给 server：Codex `codex.open { codexPath }`、Claude `codex.open { claudePath, agent:'claude' }`、pi `codex.open { piPath, agent:'pi' }`（T22 的 `piPath` 由并行任务卡添加） |
| `agents[...].configDir` | 由总管在启动目标上的 Agent 进程时，作为该目标进程环境的 `CODEX_HOME` / `CLAUDE_CONFIG_DIR`；不得跨目标复用、不得读取内容 |

## Agent 检测（server 侧）

- `packages/protocol/src/workspace.ts` 追加 `agent.probe`：`params { agent: 'codex'|'claude'|'pi', path? }` → `{ found, path, version?, error? }`。
- `packages/server/src/workspace/agents/**` 实现并登记到 `workspace/index.ts`。按「参数 → PATH → 常见安装目录 → 裸名字」解析，**只运行 `<exe> --version` + 文件存在性检查**（合规 §7 / R9）；Windows 的 `.cmd` 经 `cmd.exe` 启动且去掉路径里的引号；不开会话、不发 prompt、不读凭据、不注入环境变量、不打印子进程输出。
- renderer 经 `features/workspace/serverCall.ts` 的 `serverCall(targetId, 'agent.probe', { agent, path? })` 调用；目标 `target.state !== 'ready'` 时按钮禁用并显示「连接后检测」。
- 「检测认证」单独调用 `agent.authStatus`，传入当前可执行路径、配置目录和适用的 pi 提供方。查询只显示认证状态，细节见 [Agent 适配规范 §7](../../../../../../../docs/agent-adapters.md#7-进程安装与探测)。

## 导入与导出

- `ConfigTransferSection` 调用 `config.describe`（明细）、`config.export` 和 `config.import`，文件经 main 的系统对话框读写（`main/configFile.ts`）。
- 导出可逐个挑选连接和项目（`connectionIds` / `projectIds`，全选时省略）。新增按目标保存的设置要在 `exportConfig.ts` 的 `settingsForTargets` 登记，避免带出未选连接的内容。
- 明细里的项目按所属连接分组，勾选分组只影响组内项目。没有内容的部分不可勾选，由 `isEmptySection` 判断。导入完成后导出区重新读取明细。
- 格式、校验与加密在 `backend/configTransfer/configFile.ts`，对应关系在 `matchConfig.ts`，合并写入在 `importConfig.ts`。格式不兼容的改动要提升 `CONFIG_VERSION`。
- 新增 `settings.json` 字段会随 `sanitizeAppSettings` 自动导出。若它能放宽权限或指定可执行文件，要在 `mergeImportedSettings` 里受 `keepTrust` 控制。
- 新增 `localStorage` 偏好要在 `configPreferences.ts` 登记，值里含连接或项目 id 的放入对应列表以便换算。

## 远程访问 / 关于

- 软件更新并入关于页，由 `UpdateSettings` 渲染手动检查按钮和自动检查开关。搜索时只显示命中的设置行。
- 侧栏和命令面板的「远程访问」入口打开设置页的远程访问分类。该分类直接渲染 `MobileSettings` 表单，修改后通过「保存设置」提交。
- 关于页写明「QingCode 是第三方客户端，与 OpenAI、Anthropic 无隶属关系；所有用量计入用户自己的账号」（合规 §5），并给出开源组件占位。
- Agent settings retain the official login instructions and the pi tool approval warning. Account and quota requests display fields using `agent.authStatus` with `details: true`. Email is masked until clicked. Login and logout open a temporary target terminal. The user enters the command and completes the official flow. Closing the terminal rechecks status. Settings never read credentials or submit authentication commands.

## 假设

1. `SettingsAgentKind` 单独定义含 `pi`，**没有改** `AgentKind`（并行任务卡 T22 正在扩它），避免类型冲突。
2. 「连接」分类列出已保存的目标，支持新增 SSH 或连接码直连目标，编辑按钮仅用于 SSH 目标。
3. 通用及 Agent 设置的开关和下拉即时保存。路径输入在失焦或按 Enter 时提交。保存失败会回滚并显示错误。
4. 主题目前固定深色，浅色置灰标「即将支持」，不写入设置文件。
