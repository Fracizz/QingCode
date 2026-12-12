import {
  agentLabel, formatDuration, readTaskLinks, subagentStatusTone, t, terminalTaskStatus, terminalTaskTree,
  type RelatedTask, type TerminalSubagent, type TerminalTaskNode,
} from '@qn/codex-client'
import { ChevronDown, ChevronRight, GitFork, Link2, Plus, Unlink, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import './terminalTaskTree.css'

type Props = {
  tasks?: readonly TerminalSubagent[]
  registerBackHandler?: (back: () => void) => () => void
  children: ReactNode
}

/** 两端共用只读视图。仅在面板打开时订阅其他主机的会话，避免流式输出触发整个终端聊天重绘。 */
export function TerminalTaskTree({ tasks = [], children, registerBackHandler }: Props) {
  const [open, setOpen] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = dialog.current
    if (!open || !node) return
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [open])
  useEffect(() => open ? registerBackHandler?.(() => setOpen(false)) : undefined, [open, registerBackHandler])

  const active = tasks.filter(({ status }) => status === 'working').length
  const completed = tasks.filter(({ status }) => status === 'completed').length
  const label = t('任务树')
  return <>
    <button type="button" className="qn-tasks-trigger" aria-label={label} aria-expanded={open} aria-haspopup="dialog"
      data-qn-tip={label} onClick={() => setOpen(true)}>
      <GitFork size={16} aria-hidden />
      {!!tasks.length && <span data-active={active > 0}>{completed}/{tasks.length}</span>}
    </button>
    {open && createPortal(
      <dialog ref={dialog} className="qn-terminal-tasks qn-no-drag qn-scroll" aria-label={label}
        onCancel={(event) => { event.preventDefault(); setOpen(false) }}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) setOpen(false) }}>
        <div>
          <header><strong>{label}</strong>
            <button type="button" aria-label={t('关闭')} onClick={() => setOpen(false)}><X size={18} aria-hidden /></button>
          </header>
          <section>
            <h3>{t('子代理')}</h3>
            {tasks.length ? <>
              <p role="status">{t('已完成 {done}/{total}，运行中 {active}，失败 {failed}', {
                done: completed, total: tasks.length, active, failed: tasks.filter(({ status }) => status === 'failed').length,
              })}</p>
              <TaskBranches nodes={terminalTaskTree(tasks)} />
            </> : <p>{t('当前对话暂无子代理。')}</p>}
          </section>
          {children}
        </div>
      </dialog>, document.body)}
  </>
}

function Status({ text }: { text: string }) {
  return <span className="qn-task-status" data-tone={subagentStatusTone(text)}>{text}</span>
}

function TaskBranches({ nodes, depth = 0 }: { nodes: TerminalTaskNode[]; depth?: number }) {
  return <ul className={depth && depth <= 4 ? 'qn-tasks-nested' : ''}>
    {nodes.map(({ task, children }) => <TaskBranch key={task.id} task={task} branches={children} depth={depth} />)}
  </ul>
}

function TaskBranch({ task, branches, depth }: { task: TerminalSubagent; branches: TerminalTaskNode[]; depth: number }) {
  const [expanded, setExpanded] = useState(true)
  const [details, setDetails] = useState(false)
  const duration = task.startedAt && task.updatedAt && task.updatedAt > task.startedAt
    ? formatDuration(task.updatedAt - task.startedAt) : undefined
  const Toggle = expanded ? ChevronDown : ChevronRight
  const name = task.description || task.name
  const latest = task.activity.at(-1)
  return <li>
    <div className="qn-task-row">
      {!!branches.length && <button type="button" aria-label={t('下级任务 · {name}', { name })} aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}><Toggle size={16} aria-hidden /></button>}
      <button type="button" aria-expanded={details} className="qn-task-item" onClick={() => setDetails(!details)}>
        <span>
          <strong>{name}</strong>
          <small>{[task.name !== name && task.name, duration, latest?.tool].filter(Boolean).join(' · ')}</small>
        </span>
        <Status text={terminalTaskStatus(task.status)} />
        {details ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
      </button>
    </div>
    {details && <div className="qn-task-details">
      <strong>{name}</strong>
      {!!task.activity.length && <ol aria-label={t('活动记录 · {count}', { count: task.activity.length })}>
        {task.activity.map((item) => <li key={item.id}>
          <span>{item.tool}{item.summary && ' · ' + item.summary}</span><Status text={terminalTaskStatus(item.status)} />
        </li>)}
      </ol>}
      {task.result && <p>{task.result}</p>}
      {!task.activity.length && !task.result && <p>{t('暂无子代理详情。')}</p>}
    </div>}
    {expanded && !!branches.length && <TaskBranches nodes={branches} depth={depth + 1} />}
  </li>
}

export function RelatedTasks({ scope, options }: { scope: string; options: RelatedTask[] }) {
  const [linked, setLinked] = useState(() => {
    try { return readTaskLinks(localStorage.getItem(scope)) } catch { return [] }
  })
  const [error, setError] = useState(false)
  const [adding, setAdding] = useState(false)
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(20)
  const available = new Map(options.map((option) => [option.key, option]))
  const needle = filter.trim().toLowerCase()
  const matches = adding ? [...available.values()].filter((task) =>
    !linked.includes(task.key) && (!needle || [task.title, task.project, task.host, agentLabel(task.agent)]
      .some((value) => value.toLowerCase().includes(needle)))).sort((a, b) => b.updatedAt - a.updatedAt) : []

  function update(next: string[]) {
    try {
      if (next.length) localStorage.setItem(scope, JSON.stringify(next))
      else localStorage.removeItem(scope)
      setLinked(next)
      setError(false)
    } catch {
      setError(true)
    }
  }

  return <section>
    <div className="qn-task-row">
      <h3>{t('关联对话')}</h3>
      <button type="button" aria-expanded={adding} onClick={() => setAdding(!adding)}>
        <Link2 size={15} aria-hidden />{adding ? t('收起列表') : t('关联其他对话')}
      </button>
    </div>
    <p>{t('只读查看已加载的对话。关联仅保存在本设备。')}</p>
    {error && <p role="alert">{t('本地保存失败。请检查可用空间和存储权限，再重试。')}</p>}
    <ul>
      {linked.map((key) => <LinkedRow key={key} task={available.get(key)}
        unlink={() => update(linked.filter((entry) => entry !== key))} />)}
    </ul>
    {adding && <>
      <input type="text" value={filter} aria-label={t('搜索主机、项目或对话')} placeholder={t('搜索主机、项目或对话')}
        onChange={(event) => { setFilter(event.target.value); setLimit(20) }} />
      {!matches.length && <p>{t('没有匹配的可关联对话。')}</p>}
      {matches.slice(0, limit).map((item) =>
        <button key={item.key} type="button" className="qn-task-item" onClick={() => update([...linked, item.key])}>
          <TaskTitle task={item} /><Plus size={16} aria-hidden />
        </button>)}
      {matches.length > limit && <button type="button" onClick={() => setLimit(limit + 20)}>{t('加载更多')}</button>}
    </>}
  </section>
}

function TaskTitle({ task }: { task: RelatedTask }) {
  return <span>
    <strong>{task.title}</strong>
    <small>{[task.host, task.project, agentLabel(task.agent), task.durationMs != null && formatDuration(task.durationMs)]
      .filter(Boolean).join(' · ')}</small>
  </span>
}

function LinkedRow({ task, unlink }: { task?: RelatedTask; unlink: () => void }) {
  const [details, setDetails] = useState(false)
  const title = task?.title ?? t('对话尚未加载或不可用')
  return <li>
    <div className="qn-task-row">
      {task ? <button type="button" className="qn-task-item" aria-expanded={details} onClick={() => setDetails(!details)}>
        <TaskTitle task={task} /><Status text={task.status} />
        {details ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
      </button> : <p>{title}</p>}
      <button type="button" aria-label={t('解除关联 · {name}', { name: title })} onClick={unlink}>
        <Unlink size={15} aria-hidden />
      </button>
    </div>
    {details && task && <div className="qn-task-details">
      <strong>{task.title}</strong><p>{task.result || t('本设备暂无这轮对话的结果。')}</p>
    </div>}
  </li>
}
