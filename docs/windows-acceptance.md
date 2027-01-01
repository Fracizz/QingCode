# Windows 目标：server 行为补齐与本机验收（T24）

> 本次验收在**本机 Windows 11 x64** 上执行（Node v24.18.0、git 2.45.2.windows.1、
> `rg` 存在于 `%USERPROFILE%\.pi\agent\bin`、`claude.exe` 存在于
> `%USERPROFILE%\.local\bin`、本机未安装 codex）。测试全部使用 `os.tmpdir()` 下的临时目录/仓库，
> 结束后清理。红线见 `docs/agent-adapters.md`。

## 0. 自动验收结果

| 命令 | 结果 |
|---|---|
| `pnpm exec tsc -p packages/server/tsconfig.json` | 通过，0 错误 |
| `pnpm exec tsc -p packages/protocol/tsconfig.json` | 通过，0 错误（附加检查） |
| `pnpm exec vitest run packages/server/src/workspace` | 16 个文件 / 175 个用例：174 通过、1 跳过（仅 POSIX 权限位用例） |
| `pnpm exec vitest run packages/server/src` | 49 个文件 / 378 个用例：376 通过、2 跳过（附加检查） |
| `node packages/server/build.mjs` | 成功，`apps/desktop/resources/server/qn-server.cjs` 2 984 800 字节，sha256 `81604f0ca86a` |

复现步骤：在仓库根（`D:\code\qingcode-next`）依次执行上表命令；本机验收用例集中在
`packages/server/src/workspace/**` 内标有 `it.skipIf(process.platform !== 'win32')` 的用例。

## 已有远端服务时首次安装

在临时状态目录验证，保留正在使用的终端和用户数据。

1. 先通过 SSH 启动服务，再由桌面 Electron 执行 `ensure`。检查两端复用相同 PID。本机管道和 SSH 的 `connect --stdio` 均能握手并完成 `ping`。
2. 模拟旧版服务继续占用管道、状态目录已清空且服务无法写回凭据。连续两次明确返回 `auth` 后，新版使用状态目录下的 `.qn-recovery` 和独立管道。再次从两端连接应复用恢复后的进程。旧进程继续运行，原终端不会迁移。
3. 删除支持凭据恢复的实例的临时 token 文件，验证重连仍使用原 PID。保留 `daemon.json` 或定时任务、直连配置时，确认拒绝握手不会新建隔离目录。

## Rust 版覆盖安装

1. 在同一个 Windows 用户下安装 Rust 0.1.23，添加项目和 SSH 连接，并记录安装路径。运行新版安装器，确认只提示可在应用内导入。安装结束后从开始菜单启动，检查快捷方式指向新版、已安装应用仅有一项，并且旧数据库仍在。
2. 首次启动后选择导入，核对连接、主机指纹、项目和勾选导入的密码。确认默认 Rust 数据目录已清理，项目目录及另选的备份文件仍可读取。暂不导入时，确认可以稍后从侧栏打开导入。
3. 在空白用户、定制安装目录和已经装有 Next Beta 的用户各复测一次。安装失败或凭据导入失败时，检查旧数据库仍可重试。

## 应用内更新

标准版检查 GitHub 整包及已配置的发布镜像分片更新。带 `-offline` 的集成版只检查 GitHub 正式版，只有标准版附件时不提示换版。旧版没有安装类型标记时按标准版处理。

1. 从旧版打开「软件更新」，选好下载来源后点「下载更新」，确认弹窗用一条进度条显示百分比。选择「后台下载」，分别在下载中和下载完成后重新打开弹窗，确认进度接续且已完成的安装包可直接安装。
2. 点击「安装并重启」，确认弹窗显示复验和安装准备状态。旧进程退出后，确认深色小窗显示应用图标，标题依次显示「正在准备更新」「正在安装更新」「更新完成」，下方目标版本号保持不动。全程只有一条总进度，进度不倒退，完成时保持满格直到小窗关闭。确认自动打开安装目录中的新版 `qingcode.exe`，核对「关于」版本号，检查项目和会话可恢复。
3. 分别用默认目录、含空格或中文的定制目录、全用户安装复测。全用户安装接受提权后只出现一个安装状态窗口，并以普通用户身份打开应用。在 100%、150% 和 200% 缩放下核对小窗文字与图标清晰，中英文标题和 Beta 版本号均完整显示。手动运行安装包时仍可使用安装向导。
4. 在点击安装前改动下载文件，确认应用要求重新下载。模拟安装器进程无法创建，确认旧应用保持打开，原包可用于重试。

## 1. 路径

验收步骤：

1. 用盘符（`C:\`、`c:/`）、UNC（`\\server\share`）、`\\?\` 长路径前缀、混用斜杠调用
   `fs.stat` / `fs.read` / `fs.write`；大小写不同的同一路径应命中同一文件。
2. 用 `fs.delete` 删除 `C:\`、`%USERPROFILE%`、UNC 共享根，必须返回 `params` 且不删除任何内容。
3. 用带大小写差异 / 混用斜杠 / `\\?\` 前缀的 `cwd` 调用 `git.status`，
   用大小写不同的文件名调用 `git.diff`，应定位同一仓库与同一文件。

本次结果：**通过**。

- `packages/server/src/workspace/paths.test.ts`：长路径前缀还原、大小写/斜杠归一、去重、父子目录判断、win32/posix 实现选择。
- `packages/server/src/workspace/fs/logic.test.ts`：绝对路径识别（含 `\\?\`、UNC）、保护目录（盘符根、UNC 根、主目录大小写差异）。
- `packages/server/src/workspace/fs/ops.test.ts`：本机真实目录的大小写 + 混用斜杠读取、`\\?\` 前缀下 >260 字符路径的建目录/写/读。
- `packages/server/src/workspace/git/pure.test.ts` + `git/integration.test.ts`：真实 git 仓库下混用斜杠与大小写 cwd、`\\?\` 前缀 cwd、大小写不同的文件名 pathspec（由 `canonicalizeRepoRelative` 按磁盘真实名称归一）。
- 限制：本机没有可用 UNC 共享，UNC 只做了纯逻辑与路径计算验证，未跑真实 UNC IO。

## 2. 编码与换行

验收步骤：

1. 写 UTF-8 BOM + CRLF 文件，`fs.read` 应去掉 BOM 并带 `bom:true`，CRLF 原样保留；
   `encoding:'base64'` 时返回原始字节（含 BOM）。
2. `fs.write { bom:true }` 写回 UTF-8 BOM；`bom:false` 不加前缀。
3. 写 UTF-16 LE / BE（带 BOM、含中文、emoji 代理对、CRLF）文件，`fs.read` 应返回 utf8 文本，
   并标 `bom:true` 与源编码；把读到的元数据原样传回 `fs.write` 后字节完全一致。
4. UTF-32 BOM 与无 BOM 的 UTF-16 按二进制处理（`binary:true`）。

本次结果：**通过**（`fs/encoding.test.ts`、`fs/ops.test.ts`、`fs/logic.test.ts`）。

协议字段只追加到 `packages/protocol/src/workspace.ts`：`FsReadResult` 增加可选 `bom`、
`sourceEncoding`，`FsWriteParams` 增加可选 `bom`、`sourceEncoding`。
`encoding` 字段仍表示返回内容的编码（`utf8` / `base64`），源编码另用 `sourceEncoding` 标注。

## 3. fs.watch

验收步骤：

1. `fs.watch {paths:[项目根]}`，在**子目录**内新建文件，200ms 去抖后应收到 `evt fs.changed`
   且路径为绝对路径（Windows/macOS 用 `recursive:true`，Linux 仍逐目录）。
2. 传入大小写不同的同一目录两次，事件里不应出现大小写重复的同一路径。
3. 再次调用（含空数组）全量替换、连接断开时清理 watcher。

本次结果：**通过**（`fs/watch.test.ts`：递归监听子目录、大小写归一去重、全量替换、断连清理、上限、非法参数）。

## 4. fs.search

验收步骤：

1. 项目根下建 `$RECYCLE.BIN`、`System Volume Information` 并放入命中文件，
   Node 兜底遍历（无 rg 路径）应跳过它们；文件名搜索大小写不敏感。
2. 写 `.gitignore`（`dist/`、`*.log`、`!keep` 取反、`src/generated/**`、嵌套 `.gitignore`），
   搜索结果应尽量遵守；同一路径大小写不同不重复推送。

本次结果：**通过**（`fs/ignore.test.ts`、`fs/search.test.ts`、`fs/searchLogic.test.ts`）。
说明：`.gitignore` 简化规则作用于 Node 兜底遍历；rg 路径仍用 `--no-ignore` +
固定排除 glob（含两个 Windows 系统目录），与原行为一致。

## 5. Git

验收步骤：

1. 本机真实 git（临时仓库）跑 `git.status` / `git.diff`；确认命令带
   `-c core.quotepath=false`、`-c core.longpaths=true`（不覆盖 `core.autocrlf`）。
2. 中文文件名不应被转义成 `\344\270...`；`core.autocrlf=true` 的仓库里改一行后
   diff 只显示该行，不整文件显示为改动。
3. PATH 之外（Program Files\Git\cmd、`%LOCALAPPDATA%\Programs\Git\cmd`）的 `git.exe` 能被解析到。

本次结果：**通过**。

- `git/run.test.ts`：候选顺序、存在性注入、全局 `-c` 参数不含 autocrlf、真实 `git --version` 带全局参数可执行。
- `git/integration.test.ts`：本机真实仓库 + `core.autocrlf=true`，CRLF 文件改一行后 diff 只含 `-two/+TWO`；
  中文文件名 diff 未转义；混用斜杠/大小写/`\\?\` 前缀 cwd；文件名大小写归一。

## 6. Agent 可执行文件解析

验收步骤：

1. Windows 下解析 codex：PATH → `%APPDATA%\npm`（`codex.cmd`）→
   `%LOCALAPPDATA%\Microsoft\WindowsApps`（`codex.exe`）→ 官方安装器目录；claude：
   PATH → `%USERPROFILE%\.local\bin\claude.exe` → npm 全局 / WindowsApps，不列 `.cmd`。
2. `.cmd` / `.bat` 启动不得用 `shell:true` 拼接参数；用含空格、`&` 的真实批处理文件
   验证参数安全、stdio 可收发，并验证参数里的 cmd 元字符不会执行注入命令。
3. 显式路径优先；JSON 数组测试钩子（假 codex）不受影响。

本次结果：**通过**（`workspace/agentExec.test.ts`：候选纯函数 + 本机真实 `.cmd` 启动 + stdin/stdout + 注入防护；
`claude/resolve.test.ts` 原有解析用例仍通过）。

合规：`docs/agent-adapters.md` §7 / R1 / R5 / R7 —— 只做路径解析与 `--version`，
不下载/安装/升级 Agent、不碰凭据、不改 `clientInfo`、不自动应答审批、不注入环境变量。

### 官方脚本安装 Codex（待验收）

在没有 Node.js/npm、也没有 Codex CLI 的 Windows 账户上执行，可以已装 Codex 桌面版：

- [ ] 「设置 → 智能体」检测 Codex 显示未安装。点「安装」并确认后，窗口提示没有 npm，改为显示官方脚本命令，此时尚未安装任何内容。
- [ ] 点「用官方脚本安装」后安装成功，显示版本和 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`，没有弹出 PowerShell 窗口或启动 Codex。
- [ ] 不重启 QingCode，重新检测仍能找到 Codex，登录后可以新建对话。
- [ ] 断网重试时显示 PowerShell 的错误，中文系统上没有乱码。

## 7. 直连连接（待验收，由总管在 10.87 实测）

T24 范围不含 `direct/**`、`sshTarget.ts`、`remoteCommands.ts`、`daemon.ts`，以下仅列待验收项：

- [ ] 10.87（Windows，Claude Code 2.1.331 已登录）作为「本机」目标时，
      `qn-server.cjs ensure` 能否用 Electron 自带 Node detached 拉起常驻 daemon，命名管道可连。
- [ ] 证书指纹固定：复制连接信息 → 手机/另一台电脑导入 → TLS 直连；
      指纹不符（重新生成证书或地址指向另一台电脑）应拒绝并给出提示。
- [ ] Windows 目标 `direct enable` / `direct grant` / `direct revoke` / `direct status`
      在 `%LOCALAPPDATA%\qingcode-next\server` 下的读写与 daemon 重读配置。
- [ ] 直连 5 秒超时失败（含指纹不符）回退 SSH，状态说明带原因；
      `codex.attach {sinceSeq}` 重连回放正常。
- [ ] Windows 远端（SSH）部署：探测退化为 cmd/PowerShell 分支、`node -e` base64url 脚本写文件、
      SFTP `/C:/...` 路径、WMI 拉起 daemon 与断线不丢会话。
- [ ] Windows 退出重开及覆盖安装后，开启恢复上次目标，配置至少四台自动连接 SSH 主机，其中一台离线。记录当前项目与首批会话出现的时间，确认离线主机不会挡住当前目标，后台连接按侧栏优先分批启动。覆盖安装时同时检查旧 Server 上正在运行的会话，待空闲后确认升级及重连。
- [ ] 分别停在运行中的 Codex 对话和 Claude 终端对话，退出重开及覆盖安装后，确认自动打开原对话并继续显示进度，没有重复启动 CLI。停在新对话时重开，仍为新对话。
- [ ] 用带同一发布公钥的旧、新两版分别测试 Windows TLS 直连和账户节点经 Hub 更新。阻断测试进程的 GitHub 请求，验证桌面端可补传，用户终端运行期间不会切换。关闭终端后检查 PID、版本、原授权重连及节点自启。替换损坏包时应拒绝更新，模拟新版启动失败时应回到旧版并冷却 6 小时。
- [ ] 用测试构建提高最低 Node 版本，目标机保留旧 Node。验证标准版缓存或集成版可中转 Windows ZIP，目标机只提取校验通过的私有 node.exe。升级前后比较系统 PATH、用户 PATH 和开发终端中 `where.exe node` 的输出。
- [ ] 分别经 Windows 本机命名管道、Windows SSH 和开启直连加速的 Windows SSH 连接旧 Server。连接时保持一个用户终端打开，确认终端正常运行且仍显示「Server 待更新」。关闭终端后确认替换命令在旧连接断开后继续执行，自动重连到新版并清除「Server 待更新」。
- [ ] 在已支持空闲升级的 Windows SSH Server 上保留多个已完成、有会话 ID 的 Agent 终端，开启终端休眠后连接带新版 Server 的电脑。核对空闲满 1 分钟后可自动更新，重连后可从历史继续。分别在等待期内从手机发送新任务、等待审批、保留终端草稿或排队消息、关闭休眠、打开普通 Shell，核对更新继续等待。
- [ ] Windows x64 和 ARM64 目标机没有 Node 时，试连只探测。正式连接用 PowerShell 校验压缩包，只提取 node.exe，复连不重新上传。断网且无缓存时，集成版应能首次部署到 Windows x64。标准版和 ARM64 目标应提示缓存路径，预置后可重试。联网后验证 GitHub 归档下载及官网回退。确认取消或错误摘要不会覆盖可用版本。
- [ ] 先用私有 Node 连接，再由用户自行安装其他版本。确认系统与用户 PATH 均未被 QingCode 改动，重新登录后新终端与项目命令选中用户版本，旧 daemon 和已有会话正常。
- [ ] 直连会话禁止调用 `server.shutdown` / `direct.reload` / `direct.status`（`forbidden`）。
- [ ] 本机未安装 codex，需在 10.87 或 93 上验证 codex `app-server` 真实启动（`codex.open` → 初始化 → 流式消息）。

## 8. 本次实现假设

1. `FsReadResult` 新增 `sourceEncoding` 而不是改写 `encoding`：`encoding` 仍是返回内容的编码
   （UTF-16 源已解码为 utf8 内容），源编码单独标注；客户端把 `bom` / `sourceEncoding` 原样传回
   `fs.write` 即可按原编码写回。
2. UTF-16 的 `fs.read {offset}` 按双字节码元对齐（奇数偏移回退到 BOM 之后的偶数边界），
   `length` 是消费的原始字节数（含 BOM）。
3. 只识别带 BOM 的 UTF-16 LE/BE；UTF-32 BOM 与无 BOM 的 UTF-16 按二进制处理。
4. Windows `.cmd` 路径中若含 `%`、`!`、`"`、CR/LF/NUL 会被拒绝（cmd 会展开或注入），
   改用 `.exe` 或不含这些字符的路径；不经 `shell:true`。
5. 简化的 `.gitignore` 只支持注释、`!`、`目录/`、`*` / `**` / `[]` 通配与目录锚定，
   不支持转义空格与 `git check-ignore` 的完整语义。
6. `fs.watch` 在 Linux 仍逐目录；macOS 不支持 `recursive` 时自动退回逐目录。
7. `git` 路径大小写归一通过 `readdir` 取磁盘真实名称；文件已从工作区删除时保留客户端写法，
   此时 `git show <ref>:<path>` 仍可能区分大小写。

## 9. 桌面终端

2026-11-28 在 Windows 10.87 上，以 Node 22.23.2 启动隔离 daemon，通过命名管道测试系统 ConPTY。三次 `term.open` 往返为 751、824、741 毫秒。PowerShell 中文输出、`Ctrl+C` 中断、92 × 29 缩放、备用屏进出、断开后接回原终端以及退出码 7 均通过。请求空闲关闭时，daemon 在终端存活期间返回 `server_busy`，终端结束后允许关闭。

电脑版以现有 `term.snapshot` 接口上传当前屏幕和有限回滚历史，快照保存在目标 daemon 内存。缓冲截断时可用快照和连续增量接回，快照落后太多时会提示历史缺失。强制替换 daemon 会结束其终端。Windows 的 Electron 安装包交互和实际安装包升级仍需实机验证。

同日在 10.87 用当前构建复测隔离 daemon。两个命名管道客户端从同一版本并发保存 UTF-16 LE 文件时，只有一个请求成功，另一个收到 `conflict`。重新读取时保留 BOM 和文本编码。系统 ConPTY 通过中文输入输出、92 × 29 缩放、客户端断开后接回、活动终端阻止 daemon 空闲关闭和退出码 7 检查。

## 10. Live Server upgrade

- [ ] Launch an installed T78-capable desktop. Verify the local daemon executable is the versioned `qn-node.exe` under the Server state directory. Start a turn awaiting approval and a ConPTY shell, then exit the desktop.
- [ ] Install a newer compatible desktop over the existing installation. Confirm the original daemon PID and shell survive. Reopen the old conversation and approve it. While the old turn is still running, start a second conversation and terminal using the updated runtime.
- [ ] Check the versions and remaining work in Settings → Connections. Close both shells and finish all turns. Confirm the daemon advances to the new build and both conversations can resume after reconnection.
