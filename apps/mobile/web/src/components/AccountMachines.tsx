import { parseAccountInvite, t } from '@qn/codex-client'
import { ChevronDown, ChevronRight, Folder, LogOut, Server, Smartphone, UserRound } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { joinAccount, leaveAccount, openMachineProject } from '../account'
import { useAccount } from '../accountState'
import { getGateway } from '../client'
import { isHubHost } from '../link'
import { connectionName } from '../names'
import { friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import type { Connection, Project } from '../types'
import { useWorkspace } from '../workspace'
import { Badge, Button, Dialog, Note, StatusDot } from './ui'

const PREVIEW_PROJECTS = 3
const noProjects: Project[] = []

/** 手机到当前机器实际走的线路。事件流建立后才有结论。 */
function useRoute(conn: Connection | undefined): 'direct' | 'hub' | null {
  return useApp((s) => !conn || s.activeId !== conn.id || !gatewayAvailable(s) ? null
    : isHubHost(conn.host) && !getGateway().viaLan?.(conn) ? 'hub' : 'direct')
}

/** 已选中这台机器，但事件流还没连上。 */
const useConnecting = (id: string) => useApp((s) =>
  s.activeId === id && !s.eventsConnected && !s.eventsError && !s.needsRepair[id] && s.connectionStatus[id] !== 'offline')

/** 从手机画到这台机器的连线。通往当前机器的一段点亮，经过的卡片画直线。 */
function MachineWire({ state, passing, last }: { state: 'direct' | 'hub' | 'connecting' | 'online' | 'offline'; passing: 'direct' | 'hub' | 'connecting' | null; last: boolean }) {
  return (
    <span className="qn-wire" aria-hidden>
      {!last && <i className="qn-wire-trunk" />}
      <svg width="28" height="46" data-state={state}>
        <path d="M14 0V34Q14 44 24 44H28" />
        <path d="M14 0V34Q14 44 24 44H28" className="qn-wire-flow" />
      </svg>
      {passing && <i className="qn-wire-trunk" data-state={passing} />}
    </span>
  )
}

type MachineView = { tone: 'ok' | 'warn' | 'danger' | 'muted'; label: string; online: boolean }

/** 顶层机器卡片：点名称进工作台，点项目直接进入该项目的对话列表。 */
function MachineCard({ conn, only, passing, last }: { conn: Connection; only: boolean; passing: 'direct' | 'hub' | 'connecting' | null; last: boolean }) {
  const current = useApp((s) => s.activeId === conn.id)
  const connected = useApp((s) => s.activeId === conn.id && gatewayAvailable(s))
  const probe = useApp((s) => s.connectionStatus[conn.id] ?? 'unknown')
  const repair = useApp((s) => s.needsRepair[conn.id])
  const versionError = useApp((s) => s.connectionVersionErrors[conn.id])
  const latency = useApp((s) => s.connectionLatencyMs[conn.id])
  const route = useRoute(conn)
  const connecting = useConnecting(conn.id)
  const activate = useApp((s) => s.activate)
  const list = useWorkspace((s) => s.projects[conn.id])
  const loadProjects = useWorkspace((s) => s.loadProjects)
  const [expanded, setExpanded] = useState(only)
  const view: MachineView = repair ? { tone: 'danger', label: t('登录失败'), online: false }
    : versionError ? { tone: 'danger', label: t('版本不兼容'), online: false }
      : connected ? { tone: 'ok', label: t('已连接'), online: true }
        : connecting ? { tone: 'warn', label: t('连接中…'), online: false }
        : probe === 'online' ? { tone: 'ok', label: t('在线'), online: true }
          : probe === 'offline' || probe === 'mismatch' ? { tone: 'muted', label: t('离线'), online: false }
            : { tone: 'warn', label: t('检测中…'), online: false }
  useEffect(() => {
    if (view.online) void loadProjects(conn.id, { reuse: true })
  }, [conn.id, loadProjects, view.online])

  const projects = [...(list?.items ?? noProjects)].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
  const shown = expanded ? projects : projects.slice(0, PREVIEW_PROJECTS)
  return (
    <section className="qn-machine" aria-label={conn.name}>
      <MachineWire state={route ?? (connecting ? 'connecting' : view.online ? 'online' : 'offline')} passing={passing} last={last} />
      <div className="qn-connection-card pr-3" data-current={current || undefined}>
        <button type="button" className="qn-row-trigger" onClick={() => void activate(conn.id, 'workspace')}>
          <span className="qn-connection-icon" aria-hidden><Server size={20} strokeWidth={1.75} /></span>
          <span className="qn-row-copy qn-connection-details">
            <span className="qn-list-primary qn-clamp-2">{conn.name}</span>
            <span className="qn-connection-status">
              <Badge tone={view.tone}>{view.label}</Badge>
              {route && <span className="text-[11px] text-qn-muted">{route === 'hub' ? t('经 Hub') : t('直连')}</span>}
              {view.online && latency != null && <span className="text-[11px] text-qn-muted tabular-nums">{latency} ms</span>}
              {!view.online && projects.length > 0 && <span className="text-[11px] text-qn-muted">{t('显示上次的项目')}</span>}
            </span>
          </span>
        </button>
        <StatusDot tone={view.tone} label={view.label} />
      </div>
      {shown.length > 0 && <ul className="qn-machine-projects" aria-label={t('{name} 的项目', { name: conn.name })}>
        {shown.map((project) => (
          <li key={project.id}>
            <button type="button" className="qn-row-trigger" onClick={() => void openMachineProject(conn, project)}>
              <Folder size={17} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
              <span className="qn-row-copy">
                <span className="qn-machine-project">{project.name}</span>
                <span className="qn-subtitle">{project.path}</span>
              </span>
              <ChevronRight size={16} className="shrink-0 text-qn-muted" aria-hidden />
            </button>
          </li>
        ))}
        {projects.length > PREVIEW_PROJECTS && <li>
          <button type="button" className="qn-row-trigger qn-machine-more" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
            <ChevronDown size={16} aria-hidden data-expanded={expanded || undefined} />
            {expanded ? t('收起') : t('全部 {count} 个项目', { count: projects.length })}
          </button>
        </li>}
      </ul>}
      {view.online && list?.loaded && projects.length === 0 && <p className="qn-machine-empty">{t('还没有项目，点设备名称进入后添加。')}</p>}
      {view.online && list?.error && <p className="qn-machine-empty" role="status">{t('项目读取失败，下拉可重试。')}</p>}
    </section>
  )
}

export function AccountMachines() {
  const connections = useApp((s) => s.connections)
  const activeId = useApp((s) => s.activeId)
  const machines = connections.filter((conn) => conn.accountNode)
  const joined = useAccount((s) => s.accountId !== null)
  const removed = useAccount((s) => s.removed)
  const current = machines.findIndex((conn) => conn.id === activeId)
  const route = useRoute(machines[current])
  const connecting = useConnecting(machines[current]?.id ?? '')
  if (!joined) return null
  const live = route ?? (connecting ? 'connecting' : null)
  return (
    <div className="qn-machines">
      <div className="qn-machines-root">
        <span data-state={live ?? undefined}><Smartphone size={16} aria-hidden /></span>
        <h2 className="qn-machines-title">{t('我的设备')}</h2>
      </div>
      {removed ? <Note tone="warn" message={t('这台手机已被移出账户。需要继续使用时，请在管理电脑上重新生成加入码并扫码。')} />
        : machines.length === 0 && <Note message={t('账户里还没有设备。请在管理电脑的「设置 → 远程访问 → 我的设备」中添加。')} />}
      {machines.map((conn, index) => <MachineCard key={conn.id} conn={conn} only={machines.length === 1}
        passing={index < current ? live : null} last={index === machines.length - 1} />)}
    </div>
  )
}

function MachineChip({ conn, paired }: { conn: Connection; paired: boolean }) {
  const current = useApp((s) => s.activeId === conn.id)
  const connected = useApp((s) => s.activeId === conn.id && gatewayAvailable(s))
  const connecting = useConnecting(conn.id)
  const probe = useApp((s) => s.connectionStatus[conn.id])
  const repair = useApp((s) => Boolean(s.needsRepair[conn.id] || s.connectionVersionErrors[conn.id]))
  const activate = useApp((s) => s.activate)
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (current) ref.current?.scrollIntoView?.({ block: 'nearest', inline: 'center' }) }, [current])
  return (
    <button ref={ref} type="button" className={`qn-chip ${current ? 'qn-chip-active' : ''}`} aria-pressed={current}
      onClick={() => {
        // 留在当前列表，不跳进那台机器上次打开的对话。
        if (!current || repair) void activate(conn.id, 'workspace', { restore: false })
      }}>
      <StatusDot tone={repair ? 'danger' : connected ? 'ok' : connecting ? 'warn' : probe === 'online' ? 'ok' : 'muted'} />
      <span>{paired ? t('{name}（配对）', { name: connectionName(conn.name) }) : connectionName(conn.name)}</span>
    </button>
  )
}

/** 会话和项目页顶部的机器切换条，只有一台时不显示。 */
export function MachineSwitcher() {
  const connections = useApp((s) => s.connections)
  const activeId = useApp((s) => s.activeId)
  const connected = useApp(gatewayAvailable)
  const connecting = useConnecting(activeId ?? '')
  const current = connections.find((conn) => conn.id === activeId)
  if (connections.length < 2) return null
  return (<>
    <nav className="qn-machine-switcher" aria-label={t('切换设备')}>
      {connections.map((conn) => <MachineChip key={conn.id} conn={conn}
        // 同一台电脑可能既在账户里又单独配对，名称相同时标出来。
        paired={!conn.accountNode && connections.some((item) => item.accountNode && item.name === conn.name)} />)}
    </nav>
    {current && !connected && !connecting && <p className="qn-machine-notice" role="status">
      {t('{name} 未连接，下面是上次的内容。', { name: connectionName(current.name) })}
    </p>}
  </>
  )
}

/** 扫码、粘贴和深链得到的加入链接都在这里确认。 */
export function AccountInviteDialog() {
  const link = useAccount((s) => s.invite)
  const [joining, setJoining] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setError(null), [link])
  const invite = link ? parseAccountInvite(link) : null
  if (!link || !invite) return null
  const close = () => { if (!joining) useAccount.setState({ invite: null }) }
  const join = async () => {
    setJoining(true)
    setError(null)
    try {
      await joinAccount(link)
      useAccount.setState({ invite: null })
      useApp.setState({ page: 'connections' })
    } catch (err) {
      setError(friendlyError(err, t('加入失败，请重试。')))
    } finally {
      setJoining(false)
    }
  }
  return (
    <Dialog title={t('加入账户')} onClose={close}>
      <p className="mb-2 text-sm">{t('加入「{name}」的账户后，这台手机可以直接连接账户里的所有设备。', { name: invite.name })}</p>
      <p className="mb-4 text-xs text-qn-muted">{t('只加入你自己的账户。加入码只能使用一次。')}</p>
      {error && <div className="mb-3"><Note message={error} tone="error" /></div>}
      <div className="flex gap-2">
        <Button className="flex-1" disabled={joining} onClick={close}>{t('取消')}</Button>
        <Button className="flex-1" variant="primary" disabled={joining} onClick={() => void join()}>{joining ? t('正在加入…') : t('加入')}</Button>
      </div>
    </Dialog>
  )
}

/** 连接页操作组里的账户入口。 */
export function AccountEntry() {
  const joined = useAccount((s) => s.accountId !== null)
  const [open, setOpen] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!joined) return null
  const leave = async () => {
    setLeaving(true)
    setError(null)
    try {
      await leaveAccount()
      setOpen(false)
    } catch (err) {
      setError(friendlyError(err, t('退出账户失败，请重试。')))
    } finally {
      setLeaving(false)
    }
  }
  return (
    <>
      <button type="button" className="qn-row-trigger" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span className="qn-connection-icon" aria-hidden><UserRound size={20} strokeWidth={1.75} /></span>
        <span className="qn-row-copy qn-list-primary">{t('我的账户')}</span>
        <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
      </button>
      {open && <Dialog title={t('退出账户')} onClose={() => { if (!leaving) setOpen(false) }}>
        <p className="mb-4 text-sm text-qn-muted">{t('退出后，这台手机上的账户设备和缓存的对话会被移除。要彻底取消访问权限，还需在管理电脑上移除这台手机。')}</p>
        {error && <div className="mb-3"><Note message={error} tone="error" /></div>}
        <div className="flex gap-2">
          <Button className="flex-1" disabled={leaving} onClick={() => setOpen(false)}>{t('取消')}</Button>
          <Button className="flex-1" variant="danger" disabled={leaving} onClick={() => void leave()}><LogOut size={16} aria-hidden />{t('退出账户')}</Button>
        </div>
      </Dialog>}
    </>
  )
}
