# Git 面板（T19）

1. 侧栏「源代码管理」渲染 `<GitPanel targetId={...} cwd={...} />`，cwd 为当前项目的绝对路径；挂载即刷新，可见时每 5s 轮询、窗口获得焦点时刷新，隐藏/卸载后停止。
2. 状态栏通过 `useGitBranchStatus(targetId, cwd)` 读取工作树根目录和分支状态，有状态时渲染 `<GitBranchBadge status={status} />`。历史可单独用 `<GitHistory targetId cwd />`。
3. 对话 turn 结束时调用 `refreshGit(targetId, cwd)`；也可通过 `useGit` 读取分仓状态。
4. 差异与文件只经 `features/workspace/openers.ts` 的 `openDiff` / `openFile` 发给 T18 文件面板，路径由 `git.status.root` + 相对路径拼成绝对路径。
5. 依赖 `packages/protocol/src/workspace.ts` 的 `git.*` 与 `features/workspace/serverCall.ts`；`not_repo` / `git_missing` 显示空态，其余错误走中文提示。
6. 假设：冲突文件只出现在「冲突」分组（不再重复进已暂存/未暂存）；远端分支 `origin/foo` 切换时去掉 remote 前缀；push 无 upstream 时自动 `setUpstream:true`。
7. 文件树标识由 `useGitDecorations` 提供，`gitDecorations.ts` 一次算好整仓的文件状态和目录汇总。可见时立即读取，`fs.changed` 后延迟 1s 刷新（两次至少间隔 5s），另有 15s 轮询兜底，隐藏时停止。普通目录只在打开和窗口回到前台时探测。
8. 增删行数走 `git.diffStat`：面板可见时在每次状态刷新后异步读取，先出文件列表、数字后到。冲突分组用未暂存的数字。二进制文件和超出服务端限制（未跟踪文件 500 个、单个 1 MiB、合计 16 MiB）的文件没有数字。统计耗时较长时，轮询按上次耗时的十倍错开，手动刷新和暂存等操作立即读取。旧 daemon 不支持时不显示，同一次连接内只试一次。
9. 变更列表默认按目录分组（`gitTree.ts`），可切回平铺，选择存 `localStorage['qn-git-view']`。折叠状态只在面板内保留。
10. 提交行的分支和标签来自 `GitCommit.refs`。提交拓扑没变时由 `mergeCommitRefs` 单独更新标记，历史刷新按已加载数量重读（最多 500 条）。
11. 限制：项目组父目录不是仓库，不显示成员仓库的标识；项目经符号链接打开时，Git 返回的真实根目录与项目路径不同，也不显示标识。
