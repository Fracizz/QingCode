import { describe, expect, it } from 'vitest'
import type { DelegatedTask, DelegationCandidate } from '../../../../shared/backendApi'
import {
  workerRowStatus,
  approvalWakeText, canApply, canReview, shouldWakeForApproval, candidateUsable, dispatchBlock, groupOf, MAX_DISPATCH_WORKERS, taskActivity, tasksForProject, tasksForTerminal, tasksForThread,
  dispatchPromptTemplate, isPromptSkeleton, syncDivision, togglePick, traySummary, worktreeAvailable,
  canCleanup, clampMaxRunning, DEFAULT_DELEGATION_SETTINGS, setCoordinator, setWorker, setWorkerAccess, setWorkerAgent,
  shouldWake, sortTasks, wakeKey, wakeText, workerAccess, workerOf, WAKE_RESULT_LIMIT,
  arrangeMessage, taskTitle, toggleCandidate, workerTaskTitle, workerThreadKeys,
  ALL, boardAttention, boardColumn, canOpenWorker, cardApproval, runsInTerminal, workerOpenLabel, boardProjectKey, boardTasks, groupLeftovers, reviewNotesMessage, taskDetailRows, taskElapsed,
} from './delegationModel'

const task = (patch: Partial<DelegatedTask> = {}): DelegatedTask => ({
  id: 't1', agent: 'codex', cwd: '/work', status: 'running', turns: 1, createdAt: 1, updatedAt: 1,
  originTargetId: 'local', originThreadId: 'th-1', originAgent: 'claude', workerTargetId: 'ssh-93', prompt: 'do it',
  ...patch,
})

describe('设置编辑', () => {
  it('主控勾选与取消不重复', () => {
    const on = setCoordinator(setCoordinator(DEFAULT_DELEGATION_SETTINGS, 'local', true), 'local', true)
    expect(on.coordinators).toEqual(['local'])
    expect(setCoordinator(on, 'local', false).coordinators).toEqual([])
  })

  it('新执行方默认只开放 Codex，未配置档位时「替我批准」，不用 plan', () => {
    const settings = setWorker(DEFAULT_DELEGATION_SETTINGS, 'ssh-93', true)
    const worker = workerOf(settings, 'ssh-93')!
    expect(worker.agents).toEqual(['codex'])
    expect(workerAccess(worker, 'codex')).toBe('auto')
    expect(workerAccess(worker, 'claude', true)).toBe('fullAccess')
    expect(workerAccess({ ...worker, access: { claude: 'plan' } }, 'claude')).toBe('auto')
    expect(workerAccess(worker, 'claude')).toBe('auto')
  })

  it('Agent 列表保持固定顺序，档位按 Agent 保存', () => {
    let settings = setWorker(DEFAULT_DELEGATION_SETTINGS, 'ssh-93', true)
    settings = setWorkerAgent(settings, 'ssh-93', 'pi', true)
    settings = setWorkerAgent(settings, 'ssh-93', 'claude', true)
    expect(workerOf(settings, 'ssh-93')!.agents).toEqual(['codex', 'claude', 'pi'])
    settings = setWorkerAccess(settings, 'ssh-93', 'claude', 'auto')
    expect(workerAccess(workerOf(settings, 'ssh-93')!, 'claude')).toBe('auto')
    expect(workerAccess(workerOf(settings, 'ssh-93')!, 'codex')).toBe('auto')
    expect(workerOf(setWorker(settings, 'ssh-93', false), 'ssh-93')).toBeUndefined()
  })

  it('不支持的档位回到默认', () => {
    expect(workerAccess({ targetId: 'x', agents: ['codex'], access: { codex: 'plan' } }, 'codex')).toBe('auto')
  })

  it('并发上限限制在 1–8', () => {
    expect(clampMaxRunning(0)).toBe(1)
    expect(clampMaxRunning(20)).toBe(8)
    expect(clampMaxRunning(Number.NaN)).toBe(4)
  })
})

describe('唤醒主控', () => {
  it('进入终态时唤醒一次，已唤醒的轮次不再唤醒', () => {
    const done = task({ status: 'completed' })
    expect(shouldWake(task(), done, new Set())).toBe(true)
    expect(shouldWake(undefined, done, new Set())).toBe(true)
    expect(shouldWake(task(), done, new Set([wakeKey(done)]))).toBe(false)
    expect(shouldWake(done, done, new Set())).toBe(false)
  })

  it('追问后新一轮结束再次唤醒', () => {
    const first = task({ status: 'completed' })
    const second = task({ status: 'completed', turns: 2 })
    expect(shouldWake(first, second, new Set([wakeKey(first)]))).toBe(true)
  })

  it('没有主控会话或未结束时不唤醒', () => {
    expect(shouldWake(task(), task({ status: 'completed', originThreadId: undefined }), new Set())).toBe(false)
    expect(shouldWake(undefined, task({ status: 'waiting' }), new Set())).toBe(false)
  })

  it('有会话 id 的终端主控仍不唤醒普通对话', () => {
    const terminalTask = task({ status: 'completed', originTerminalId: 'terminal-1' })
    expect(shouldWake(task(), terminalTask, new Set())).toBe(false)
  })

  it('唤醒消息截断结果并提示 read', () => {
    const text = wakeText(task({ status: 'completed', result: 'x'.repeat(WAKE_RESULT_LIMIT + 50) }), '93')
    expect(text).toContain('Task t1 on 93 (codex) finished with status: completed.')
    expect(text).toContain('x'.repeat(WAKE_RESULT_LIMIT) + '…')
    expect(text).not.toContain('x'.repeat(WAKE_RESULT_LIMIT + 1))
    expect(text).toContain('`read t1`')
  })
})

it('进行中的任务排在前面，其余按更新时间倒序', () => {
  const list = sortTasks([
    task({ id: 'a', status: 'completed', updatedAt: 5 }),
    task({ id: 'b', status: 'running', updatedAt: 1 }),
    task({ id: 'c', status: 'failed', updatedAt: 9 }),
  ])
  expect(list.map((item) => item.id)).toEqual(['b', 'c', 'a'])
})

describe('独立工作区任务', () => {
  const worktree = { path: '/state/worktrees/t1', branch: 'qn/t1', base: 'abc' }

  it('唤醒消息带分支、改动数和 diff 提示', () => {
    const text = wakeText(task({ status: 'completed', worktree, changes: 3 }), '93')
    expect(text).toContain('Worktree branch: qn/t1, changed files: 3.')
    expect(text).toContain('`diff t1 --out <file>`')
  })

  it('只有终态且工作区还在时可清理', () => {
    expect(canCleanup(task({ status: 'completed', worktree }))).toBe(true)
    expect(canCleanup(task({ status: 'running', worktree }))).toBe(false)
    expect(canCleanup(task({ status: 'completed', worktree: { ...worktree, path: '' } }))).toBe(false)
    expect(canCleanup(task({ status: 'completed' }))).toBe(false)
  })
})

const candidate = (patch: Partial<DelegationCandidate> = {}): DelegationCandidate => ({
  targetId: 'ssh-93', name: '93', ready: true, self: false, agents: [{ agent: 'codex', access: 'default' }],
  mirror: { path: '/home/code/QingCode', projectName: 'QingCode', match: 'remote', git: true },
  ...patch,
})

describe('第三期：可视化派发', () => {
  it('界面派发的任务结束时不唤醒主控', () => {
    const user = task({ initiator: 'user', status: 'completed' })
    expect(shouldWake(task({ initiator: 'user' }), user, new Set())).toBe(false)
  })

  it('执行方多选可切换，且有上限', () => {
    let picks = togglePick([], { targetId: 'a', agent: 'codex' })
    picks = togglePick(picks, { targetId: 'a', agent: 'claude' })
    expect(picks).toHaveLength(2)
    expect(togglePick(picks, { targetId: 'a', agent: 'codex' })).toEqual([{ targetId: 'a', agent: 'claude' }])
    for (let index = 0; index < 10; index++) picks = togglePick(picks, { targetId: `t${index}`, agent: 'codex' })
    expect(picks).toHaveLength(MAX_DISPATCH_WORKERS)
  })

  it('点卡片选上第一个可用 Agent，再点取消该连接的全部 Agent', () => {
    const picks = toggleCandidate([], 'a', ['claude', 'pi'])
    expect(picks).toEqual([{ targetId: 'a', agent: 'claude' }])
    expect(toggleCandidate([...picks, { targetId: 'a', agent: 'pi' }, { targetId: 'b', agent: 'codex' }], 'a', ['claude']))
      .toEqual([{ targetId: 'b', agent: 'codex' }])
    expect(toggleCandidate([], 'a', [])).toEqual([])
  })

  it('派发模板只有任务和分工两段', () => {
    expect(dispatchPromptTemplate()).toBe('任务：\n\n分工：')
    expect(dispatchPromptTemplate(['WinDev · Claude'])).toBe('任务：\n\n分工：\n- WinDev · Claude：')
  })

  it('选中执行方时追加分工行，取消时只删除未填写的行', () => {
    const empty = dispatchPromptTemplate()
    const one = syncDivision(empty, [], ['WinDev · Claude'])
    expect(one).toBe('任务：\n\n分工：\n- WinDev · Claude：')
    const two = syncDivision('任务：修 bug\n\n分工：\n- WinDev · Claude：前端\n\n验收：通过', ['WinDev · Claude'], ['WinDev · Claude', '本机 · Codex'])
    expect(two).toBe('任务：修 bug\n\n分工：\n- WinDev · Claude：前端\n- 本机 · Codex：\n\n验收：通过')
    expect(syncDivision(two, ['WinDev · Claude', '本机 · Codex'], ['WinDev · Claude'])).toBe('任务：修 bug\n\n分工：\n- WinDev · Claude：前端\n\n验收：通过')
    // 已填写的行保留，没有分工段时补在末尾。
    expect(syncDivision(two, ['WinDev · Claude', '本机 · Codex'], ['本机 · Codex'])).toBe(two)
    expect(syncDivision('只写了任务', [], ['本机 · Codex'])).toBe('只写了任务\n\n分工：\n- 本机 · Codex：')
  })

  it('只有骨架的正文视为未填写', () => {
    expect(isPromptSkeleton('任务：\n\n分工：\n- 本机 · Codex：', ['本机 · Codex'])).toBe(true)
    expect(isPromptSkeleton('任务：修 bug\n\n分工：', [])).toBe(false)
    expect(isPromptSkeleton('任务：\n\n分工：\n- 本机 · Codex：接口', ['本机 · Codex'])).toBe(false)
  })

  it('离线、无镜像、无 Agent 的候选不可选；独立工作区要求镜像是 Git 仓库', () => {
    expect(candidateUsable(candidate())).toBe(true)
    expect(candidateUsable(candidate({ ready: false }))).toBe(false)
    expect(candidateUsable(candidate({ mirror: undefined, problem: 'no_mirror' }))).toBe(false)
    expect(candidateUsable(candidate({ agents: [] }))).toBe(false)
    const plain = candidate({ targetId: 'local', mirror: { path: '/p', projectName: 'p', match: 'same', git: false } })
    expect(worktreeAvailable([candidate(), plain], [{ targetId: 'ssh-93', agent: 'codex' }])).toBe(true)
    expect(worktreeAvailable([candidate(), plain], [{ targetId: 'local', agent: 'codex' }])).toBe(false)
  })

  it('派发按钮按开关、任务、执行方依次提示', () => {
    expect(dispatchBlock('  ', [{ targetId: 'a', agent: 'codex' }])).not.toBeNull()
    expect(dispatchBlock('x', [])).not.toBeNull()
    expect(dispatchBlock('x', [{ targetId: 'a', agent: 'codex' }])).toBeNull()
    // 选中的执行方后来不可用时说明原因，而不是只把按钮置灰。
    expect(dispatchBlock('x', [{ targetId: 'a', agent: 'codex' }], 0)).toBe('有选中的执行方暂时不可用，请取消或重新选择')
  })

  it('按发起对话和项目归类任务', () => {
    const list = [
      task({ id: 'a' }),
      task({ id: 'b', originThreadId: 'th-2' }),
      task({ id: 'c', originThreadId: undefined, originCwd: 'D:\\code\\app' }),
    ]
    expect(tasksForThread(list, 'local', 'th-1').map(({ id }) => id)).toEqual(['a'])
    expect(tasksForProject(list, 'local', 'D:/code/app').map(({ id }) => id)).toEqual(['c'])
  })

  it('同项目的多个终端各自显示自己的派发任务', () => {
    const list = [
      task({ id: 'terminal-a', originTerminalId: 'a', originThreadId: undefined, originCwd: '/work' }),
      task({ id: 'terminal-b', originTerminalId: 'b', originThreadId: undefined, originCwd: '/work' }),
      task({ id: 'different-host', originTargetId: 'ssh-93', originTerminalId: 'a' }),
      task({ id: 'closed', originTerminalId: 'a', originThreadId: undefined, dismissed: 2 }),
    ]
    expect(tasksForTerminal(list, 'local', 'a').map(({ id }) => id)).toEqual(['terminal-a'])
    expect(tasksForThread(list, 'local', 'thread-a', 'a').map(({ id }) => id)).toEqual(['terminal-a'])
    expect(tasksForProject(list, 'local', '/work')).toEqual([])
  })

  it('对话和终端按桌面发起时间排序，同一时刻的任务也保持固定顺序', () => {
    const list = [
      task({ id: 'c', createdAt: 1, dispatchedAt: 20, originTerminalId: 'term' }),
      task({ id: 'b', createdAt: 5, dispatchedAt: 10, originTerminalId: 'term', status: 'waiting' }),
      task({ id: 'a', createdAt: 10, originTerminalId: 'term', status: 'completed' }),
    ]
    expect(tasksForThread(list, 'local', 'th-1').map(({ id }) => id)).toEqual(['a', 'b', 'c'])
    expect(tasksForTerminal(list.slice().reverse(), 'local', 'term').map(({ id }) => id)).toEqual(['a', 'b', 'c'])
  })

  it('托盘汇总与动态文案', () => {
    const list = [task({ status: 'waiting' }), task({ status: 'starting', stage: 'base' }), task({ status: 'completed' }), task({ status: 'failed' })]
    expect(traySummary(list)).toEqual({ total: 4, active: 1, waiting: 1, done: 1, failed: 1 })
    expect(taskActivity(task({ status: 'starting', stage: 'base' }))).toBe('正在同步基线')
    expect(taskActivity(task({ status: 'running', activity: '编辑 a.ts' }))).toBe('编辑 a.ts')
    expect(taskActivity(task({ status: 'failed', error: 'boom', activity: 'x' }))).toBe('boom')
    expect(taskActivity(task({ status: 'failed', error: 'agent_exited' }))).toBe('执行方的 Agent 进程退出了，可能没有安装或登录')
    // 用户发起的任务没有可代批摘要，等待时点明要用户处理。
    expect(taskActivity(task({ status: 'waiting', activity: 'C:\\w\\a.txt' }))).toBe('等你处理：C:\\w\\a.txt')
    expect(taskActivity(task({ status: 'waiting', activity: 'x', pendingApproval: { requestId: 1, kind: 'command', summary: 'ls' } }))).toBe('待批准命令：ls')
  })

  it('审阅与应用的入口条件', () => {
    const done = task({ status: 'completed', worktree: { path: '/w', branch: 'qn/t1', base: 'abc' }, changes: 2 })
    expect(canReview(done)).toBe(true)
    expect(canApply(done)).toBe(false)
    expect(canApply({ ...done, originCwd: '/src' })).toBe(true)
    expect(canReview({ ...done, changes: 0 })).toBe(false)
    expect(canReview({ ...done, status: 'running' })).toBe(false)
    expect(canReview({ ...done, worktree: { ...done.worktree!, path: '' } })).toBe(false)
  })

  it('同组任务按创建顺序', () => {
    const list = [task({ id: 'b', groupId: 'g', createdAt: 2 }), task({ id: 'a', groupId: 'g', createdAt: 1 }), task({ id: 'c' })]
    expect(groupOf(list, list[0]!).map(({ id }) => id)).toEqual(['a', 'b'])
    expect(groupOf(list, list[2]!).map(({ id }) => id)).toEqual(['c'])
  })
})

describe('主控代批唤醒', () => {
  const settings = { ...DEFAULT_DELEGATION_SETTINGS, enabled: true, coordinatorApprovals: true }
  const waiting = task({ status: 'waiting', pendingApproval: { requestId: 7, kind: 'command', summary: 'pnpm test' } })

  it('开启代批、Agent 派发且有待审批项时唤醒，同一请求只一次', () => {
    expect(shouldWakeForApproval(waiting, settings, new Set())).toBe(true)
    expect(shouldWakeForApproval(waiting, settings, new Set(['approve:t1:7']))).toBe(false)
  })

  it('未开启代批、界面派发或没有待审批项时不唤醒', () => {
    expect(shouldWakeForApproval(waiting, { ...settings, coordinatorApprovals: false }, new Set())).toBe(false)
    expect(shouldWakeForApproval({ ...waiting, initiator: 'user' }, settings, new Set())).toBe(false)
    expect(shouldWakeForApproval({ ...waiting, pendingApproval: undefined }, settings, new Set())).toBe(false)
    expect(shouldWakeForApproval({ ...waiting, originThreadId: undefined }, settings, new Set())).toBe(false)
    expect(shouldWakeForApproval({ ...waiting, originTerminalId: 'terminal-1' }, settings, new Set())).toBe(false)
  })

  it('代批消息带上 approve 参数', () => {
    const text = approvalWakeText(waiting, '93')
    expect(text).toContain('approve t1 --request 7 --decision accept|decline')
    expect(text).toContain('pnpm test')
  })
})

describe('派发看板', () => {
  const wt = { path: '/w', branch: 'qn/t1', base: 'abc' }

  it('按状态分栏：等你处理、失败与待应用的改动归「需要你」', () => {
    expect(boardColumn(task({ status: 'running' }))).toBe('running')
    expect(boardColumn(task({ status: 'starting' }))).toBe('running')
    expect(boardColumn(task({ status: 'waiting' }))).toBe('attention')
    expect(boardColumn(task({ status: 'failed' }))).toBe('attention')
    expect(boardColumn(task({ status: 'completed', worktree: wt, changes: 2, initiator: 'user' }))).toBe('attention')
    // Agent 派发的改动由主控取回应用，桌面不知道是否已应用，不挂在「需要你」。
    expect(boardColumn(task({ status: 'completed', worktree: wt, changes: 2 }))).toBe('done')
    expect(boardColumn(task({ status: 'completed', worktree: wt, changes: 2, applied: { mode: 'branch', at: 2 } }))).toBe('done')
    expect(boardColumn(task({ status: 'completed', worktree: wt, changes: 0 }))).toBe('done')
    expect(boardColumn(task({ status: 'completed', result: 'ok' }))).toBe('done')
    expect(boardColumn(task({ status: 'interrupted' }))).toBe('done')
  })

  it('已忽略的任务仍可查看和处理，并从需要你的徽标移除', () => {
    const waiting = task({ id: 'waiting', status: 'waiting', agent: 'claude', termId: 'terminal',
      pendingApproval: { requestId: 1, kind: 'command', summary: 'pnpm test' } })
    const failed = task({ id: 'failed', status: 'failed' })
    const review = task({ id: 'review', status: 'completed', worktree: wt, changes: 2, workerBranch: 'main' })
    const ignored = [waiting, failed, review].map((item): DelegatedTask => ({ ...item, attentionIgnored: true }))
    const open = { project: ALL, target: ALL, closed: false }
    expect(boardTasks(ignored, open).ignored).toEqual(expect.arrayContaining(ignored))
    expect(boardAttention(ignored)).toBe(0)
    expect(tasksForThread(ignored, 'local', 'th-1')).toHaveLength(3)
    expect(cardApproval(ignored[0]!)).toEqual(waiting.pendingApproval)
    expect(boardTasks([waiting, ...ignored.slice(1)], open).attention).toEqual([waiting])
  })

  it('筛选项目、执行方与已关闭；关闭的任务不进托盘和侧栏', () => {
    const list = [
      task({ id: 'a', status: 'running', createdAt: 5, originCwd: '/p' }),
      task({ id: 'b', status: 'running', createdAt: 3, originCwd: '/p', workerTargetId: 'local' }),
      task({ id: 'c', status: 'completed', originCwd: '/q', dismissed: 9 }),
    ]
    const all = boardTasks(list, { project: ALL, target: ALL, closed: false })
    expect(all.running.map(({ id }) => id)).toEqual(['b', 'a'])
    expect(all.done).toEqual([])
    expect(boardTasks(list, { project: ALL, target: ALL, closed: true }).done.map(({ id }) => id)).toEqual(['c'])
    expect(boardTasks(list, { project: ALL, target: 'local', closed: false }).running.map(({ id }) => id)).toEqual(['b'])
    expect(boardTasks(list, { project: boardProjectKey(list[2]!), target: ALL, closed: false }).running).toEqual([])
    expect(boardAttention([task({ status: 'failed' }), task({ status: 'failed', dismissed: 1 })])).toBe(1)
    expect(tasksForThread([task({ status: 'completed', dismissed: 1 })], 'local', 'th-1')).toEqual([])
  })

  it('搜索不区分大小写，可以跨任务名称、执行方、项目、分支、编号和结果匹配', () => {
    const match = task({
      id: 'task-8273', title: '更新部署文档', agent: 'claude', originCwd: '/repo/app', status: 'completed',
      worktree: { ...wt, branch: 'qn/docs-update' }, result: 'Offline instructions verified', changes: 0,
    })
    const other = task({ id: 'task-9572', prompt: '历史任务没有独立标题\n更多说明', status: 'completed' })
    const namesFor = (item: DelegatedTask) => ({
      project: item === match ? 'Deployment Portal' : 'Repository', worker: item === match ? 'WinDev' : 'LinuxHost',
    })
    const filter = { project: ALL, target: ALL, closed: false }
    const search = (query: string) => boardTasks([match, other], { ...filter, query }, namesFor).done.map(({ id }) => id)

    expect(search('  WINdev   CLAUDE  ')).toEqual([match.id])
    expect(search('更新部署文档 portal qn/docs-update 8273 OFFLINE')).toEqual([match.id])
    expect(search('更新部署文档 linuxhost')).toEqual([])
    expect(search('历史任务')).toEqual([other.id])
    expect(search('  ')).toEqual([match.id, other.id])
    expect(boardTasks([match, other], { ...filter, closed: true, query: 'portal' }, namesFor).done).toEqual([])
    expect(boardTasks([match, other], { ...filter, project: boardProjectKey(other), query: 'portal' }, namesFor).done).toEqual([])
    expect(boardTasks([match, other], { ...filter, target: 'missing', query: 'portal' }, namesFor).done).toEqual([])
  })

  it('用时：运行中算到现在，结束的算到最后变化', () => {
    expect(taskElapsed(task({ status: 'running', createdAt: 1000 }), 4000)).toBe(3000)
    expect(taskElapsed(task({ status: 'completed', createdAt: 1000, updatedAt: 2500 }), 9000)).toBe(1500)
  })

  it('采纳一个后，同组其余留着工作区的任务可以丢弃', () => {
    const list = [
      task({ id: 'a', groupId: 'g', status: 'completed', worktree: wt }),
      task({ id: 'b', groupId: 'g', status: 'completed', worktree: wt }),
      task({ id: 'c', groupId: 'g', status: 'completed', worktree: { ...wt, path: '' } }),
      task({ id: 'd', groupId: 'g', status: 'running', worktree: wt }),
    ]
    expect(groupLeftovers(list, list[0]!).map(({ id }) => id)).toEqual(['b'])
    expect(groupLeftovers(list, task({ id: 'x' }))).toEqual([])
  })

  it('批注合成一条发回消息，引用里的代码围栏不打断格式', () => {
    const text = reviewNotesMessage([
      { id: '1', path: 'a.ts', quote: 'a.ts#L3 (new)\nconst a = 1', comment: '改成 2' },
      { id: '2', path: 'b.md', quote: 'b.md (new)\n```js', comment: 'remove fence' },
    ])
    expect(text).toContain('Review comments on your changes.')
    expect(text).toContain('1.\n```\na.ts#L3 (new)\nconst a = 1\n```\nComment: 改成 2')
    expect(text).toContain("b.md (new)\n'''js")
  })
})

describe('交给当前对话安排', () => {
  it('消息带任务原文与每个执行方的目标、Agent、目录和方式', () => {
    const text = arrangeMessage({
      prompt: '  做 k8s 管理  ',
      workers: [
        { label: 'hy-Ubuntu26', targetId: 'ssh-93', agent: 'codex', cwd: '/root/django' },
        { label: 'WinDev', targetId: 'local', agent: 'claude', cwd: 'D:\\code\\django' },
      ],
      worktree: true,
      base: 'abc123',
    })
    expect(text).toContain('QingCode 派发工具')
    expect(text).toContain('\n做 k8s 管理\n')
    expect(text).toContain('- hy-Ubuntu26（目标 ssh-93，Agent codex，目录 /root/django，独立工作区，基线 abc123）')
    expect(text).toContain('- WinDev（目标 local，Agent claude')
    expect(text).not.toContain('原样传入')
    // 基线已传到各执行方，提示主控原样带上。
    expect(text).toContain('独立工作区派发时请带上基线 abc123')
  })

  it('指定模型和推理强度时写进执行方行并提示原样传入', () => {
    const text = arrangeMessage({ prompt: 'x', worktree: false,
      workers: [{ label: 'a', targetId: 't', agent: 'codex', cwd: '/p', model: 'gpt-5.2', effort: 'high' }] })
    expect(text).toContain('- a（目标 t，Agent codex，目录 /p，模型 gpt-5.2，推理强度 high，直接在项目目录）')
    expect(text).toContain('原样传入')
  })

  it('共用目录时写明直接在项目目录', () => {
    expect(arrangeMessage({ prompt: 'x', workers: [{ label: 'a', targetId: 't', agent: 'pi', cwd: '/p' }], worktree: false }))
      .toContain('直接在项目目录')
  })
})

describe('执行方会话从列表隐藏', () => {
  it('只取该目标、有会话的任务，已关闭的任务也不列出', () => {
    expect(workerThreadKeys([
      task({ id: 'a', threadId: 'w1' }),
      task({ id: 'b', threadId: 'w2', dismissed: 5 }),
      task({ id: 'c', threadId: 'w3', workerTargetId: 'other' }),
      task({ id: 'd' }),
      task({ id: 'e', threadId: 'w0', agent: 'claude' }),
    ], 'ssh-93')).toEqual(['claude:w0', 'codex:w1', 'codex:w2'])
  })
})

it('执行方会话按目标、Agent 与会话找到任务名', () => {
  const tasks = [
    task({ id: 'a', threadId: 'w1', title: '列出目录' }),
    task({ id: 'b', threadId: 'w1', workerTargetId: 'other', title: '别的目标' }),
  ]
  expect(workerTaskTitle(tasks, 'ssh-93', 'codex', 'w1')).toBe('列出目录')
  expect(workerTaskTitle(tasks, 'ssh-93', 'claude', 'w1')).toBeNull()
  expect(workerTaskTitle(tasks, 'ssh-93', 'codex', 'w2')).toBeNull()
})

it('任务名跳过空的模板前缀行', () => {
  expect(taskTitle('任务：\n\n  实现导出\n分工')).toBe('实现导出')
  expect(taskTitle('任务：修复登录')).toBe('修复登录')
  expect(taskTitle('You are a delegated worker.', ' 导出接口 ')).toBe('导出接口')
})

describe('workerRowStatus', () => {
  it('任务结束后按执行方会话实时状态显示', () => {
    expect(workerRowStatus('interrupted', 'running')).toBe('running')
    expect(workerRowStatus('completed', 'pending')).toBe('waiting')
    expect(workerRowStatus('failed', 'idle')).toBe('failed')
    expect(workerRowStatus('interrupted', null)).toBe('interrupted')
    expect(workerRowStatus('waiting', 'running')).toBe('waiting')
  })
})

describe('任务详情', () => {
  const keys = (rows: ReturnType<typeof taskDetailRows>['progress']) => rows.map((row) => row.key)

  it('运行中显示动态和目录，缺失的工作区字段不出行', () => {
    const rows = taskDetailRows(task({ activity: '跑测试', createdAt: 1000 }), 61_000)
    expect(keys(rows.progress)).toEqual(['activity'])
    expect(keys(rows.fields)).toEqual(['cwd', 'id'])
    expect(rows.stats.find((row) => row.key === 'elapsed')?.value).toBe('1m 0s')
  })

  it('已结束的独立工作区任务显示结果、改动、应用、代批和同组', () => {
    const rows = taskDetailRows(task({
      status: 'completed', result: `  ${'done '.repeat(150)}\n  `, changes: 3, coordinatorApproved: 2,
      worktree: { path: '/wt', branch: 'qn/t1', base: '0123456789abcdef' },
      applied: { mode: 'branch', at: 2, branch: 'feat' },
    }), 5, 2)
    expect(keys(rows.progress)).toEqual(['result'])
    expect(rows.progress[0]?.value).toBe('done '.repeat(150).trim())
    expect(keys(rows.fields)).toEqual(['cwd', 'branch', 'base', 'id', 'applied', 'group'])
    expect(keys(rows.stats)).toEqual(['changes', 'approved', 'turns', 'elapsed'])
  })

  it('失败显示错误，等待时动态标黄', () => {
    expect(taskDetailRows(task({ status: 'failed', error: 'boom' }), 1).progress[0]).toMatchObject({ key: 'error', tone: 'danger' })
    expect(taskDetailRows(task({ status: 'waiting' }), 1).progress[0]).toMatchObject({ key: 'activity', tone: 'warn' })
    expect(taskDetailRows(task({ status: 'running', result: '上一轮的结果' }), 1).progress).toEqual([])
  })

  it('总览显示派发时的实际连接与回退原因', () => {
    const route = (dispatchRoute: DelegatedTask['dispatchRoute']) =>
      taskDetailRows(task({ status: 'completed', dispatchRoute }), 1).fields.find((row) => row.key === 'dispatchRoute')?.value
    expect(route('local')).toBe('本机连接')
    expect(route('ssh')).toBe('普通 SSH')
    expect(route('agent-cli-x')).toBe('Agent CLI X')
    expect(route('agent-cli-x-bundled')).toBe('内置 Agent CLI X')
    expect(route('ssh-fallback')).toBe('Agent CLI X 转发不可用，已使用普通 SSH')
    expect(route('no-peer')).toContain('未匹配到此主机的 peer')
    expect(route(undefined)).toBeUndefined()
  })
})

describe('终端执行方（Claude 只在终端运行）', () => {
  const approval = { requestId: 7, kind: 'command' as const, summary: '$ make test' }

  it('带终端 id 或 Agent 不提供对话时按终端执行方处理', () => {
    expect(runsInTerminal(task({ agent: 'claude' }))).toBe(true)
    expect(runsInTerminal(task({ agent: 'codex', termId: 'term-1' }))).toBe(true)
    expect(runsInTerminal(task({ agent: 'codex' }))).toBe(false)
    expect(workerOpenLabel(task({ agent: 'claude', termId: 'term-1' }))).toBe('打开执行方终端')
    expect(workerOpenLabel(task({ agent: 'codex', status: 'waiting' }))).toBe('打开执行方对话处理审批')
  })

  it('有终端或会话才能打开执行方', () => {
    expect(canOpenWorker(task({ agent: 'claude', termId: 'term-1', threadId: undefined }))).toBe(true)
    expect(canOpenWorker(task({ agent: 'claude', threadId: 'sid' }))).toBe(true)
    expect(canOpenWorker(task({ agent: 'claude' }))).toBe(false)
  })

  it('卡片上只为终端执行方显示批准 / 拒绝，对话执行方仍到对话页处理', () => {
    expect(cardApproval(task({ agent: 'claude', termId: 'term-1', status: 'waiting', pendingApproval: approval }))).toEqual(approval)
    expect(cardApproval(task({ agent: 'codex', status: 'waiting', pendingApproval: approval }))).toBeNull()
    expect(cardApproval(task({ agent: 'claude', termId: 'term-1', status: 'running', pendingApproval: approval }))).toBeNull()
  })
})
