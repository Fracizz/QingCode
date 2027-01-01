import { parseAccountInvite, t, watchDeviceActivity, type DeviceFlow } from '@qn/codex-client'
import { devicePacket } from '@qn/codex-client/browser/deviceFlow'
import { Check, ChevronDown, ChevronRight, Ellipsis, GripVertical, LogOut, UserRound } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { joinAccount, leaveAccount } from '../account'
import { useAccount } from '../accountState'
import { getGateway } from '../client'
import { formatAddress, isHubHost, parseLanEndpoint } from '../link'
import { pickRoute, saveDeviceOrder, useDevices, type Device } from '../devices'
import { connectionName } from '../names'
import { friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import type { Connection } from '../types'
import { useWorkspace } from '../workspace'
import { reorder } from '../sortable'
import { HoldMenuButton } from './HoldMenu'
import { SortableList } from './SortableList'
import { ComputerIcon, PhoneIcon, ServerIcon } from './deviceIcons'
import { Badge, Button, Dialog, Note, StatusDot } from './ui'

const SLOW_LATENCY_MS = 300
const DEVICE_REFRESH_DELAY_MS = 160
const collapsedKey = 'qn.mobile.accountMachinesCollapsed'

type Route = 'direct' | 'hub'

/** 探测和 RPC 优先复用局域网事件流。账户节点的主地址可以是 Hub 域名，也可能只剩私网地址。 */
function routeOf(conn: Connection): Route {
  if (getGateway().viaLan?.(conn)) return 'direct'
  if (conn.accountNode && !parseLanEndpoint(formatAddress(conn.host, conn.port))) return 'hub'
  return isHubHost(conn.host) ? 'hub' : 'direct'
}

/** 已选中这台机器，但事件流还没连上。 */
const useConnecting = (id: string) => useApp((s) =>
  s.activeId === id && !s.eventsConnected && !s.eventsError && !s.needsRepair[id] && s.connectionStatus[id] !== 'offline')

function useMachineActivity(conn: Connection, online: boolean): { flow: DeviceFlow; route: Route | undefined } {
  const [activity, setActivity] = useState<{ conn: Connection; flow: DeviceFlow; route: Route }>()
  const removed = useAccount((s) => s.removed)
  useEffect(() => {
    if (!online || removed) return
    return watchDeviceActivity(conn.id, (params) => getGateway().rpc(conn, 'server.req', {
      targetId: 'local', method: 'codex.status', params,
    }, undefined, 5000), document, (flow) => {
      // 后台保留的局域网流到期后，即使对话状态没变也要刷新线路。
      const route = routeOf(conn)
      setActivity((prev) => prev?.conn === conn && prev.flow === flow && prev.route === route ? prev : { conn, flow, route })
    })
  }, [conn, online, removed])
  // 当前事件流可以立即反映轮次开始，也包括经配对电脑访问的 SSH 目标。
  const running = useApp((s) => s.activeId === conn.id && gatewayAvailable(s) && Object.values(s.sessions)
    .some((session) => session.opened && !session.linkInterrupted &&
      Object.values(session.state.threads).some((thread) => thread.status === 'running')))
  if (!online || removed) return { flow: 'idle', route: undefined }
  const latest = activity?.conn === conn ? activity : undefined
  const flow = latest?.flow ?? 'idle'
  return { flow: flow === 'idle' && running ? 'reply' : flow, route: latest?.route }
}

/** 能单独配对的是装了桌面端的电脑，只有账户连接的按服务器显示。 */
const deviceIcon = (device: Device) => device.routes.some((conn) => !conn.accountNode) ? ComputerIcon : ServerIcon

type LiveRoute = Route | 'connecting'

/** 每台机器有独立的曲线。卡片名称换行或设备增减时，重新对齐本机和卡片中心。 */
function MachineWire({ state, flow, name, index, focused, toggle }: {
  state: LiveRoute | 'online' | 'offline'; flow: DeviceFlow; name: string; index: number; focused: boolean; toggle: () => void
}) {
  const wire = useRef<HTMLButtonElement>(null)
  const [geometry, setGeometry] = useState({ path: '', x: 0, y: 0 })
  const connected = state === 'direct' || state === 'hub' || state === 'connecting'
  useLayoutEffect(() => {
    const line = wire.current
    const card = line?.parentElement
    const list = card?.parentElement
    const phone = list?.querySelector<HTMLElement>('.qn-machines-phone')
    if (!line || !card || !list || !phone) return
    const measure = () => {
      const x = line.offsetWidth
      const y = line.offsetHeight / 2
      const center = list.clientHeight / 2 - card.offsetTop
      const startX = phone.offsetLeft + phone.offsetWidth
      const dx = x - startX
      // 越远的卡片弯得越急，避免线条贴着卡片边缘竖直走一长段。
      const bend = Math.min(0.55 + Math.abs(y - center) / 600, 0.85)
      const path = `M${startX} ${center}C${startX + dx * bend} ${center} ${x - dx * bend} ${y} ${x} ${y}`
      setGeometry((prev) => prev.path === path ? prev : { path, x, y })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    observer.observe(card)
    return () => observer.disconnect()
  }, [index])
  const { path, x, y } = geometry
  const packet = flow !== 'idle' ? devicePacket(flow, path) : null
  return (
    <button ref={wire} type="button" className="qn-wire" aria-label={t('突出显示 {name} 的线路', { name })} aria-pressed={focused} onClick={toggle}>
      <svg aria-hidden data-state={state} data-flow={connected || packet ? flow : undefined}>
        <path className="qn-device-route" d={path} />
        {(connected || packet) && <circle className="qn-device-port" cx={x} cy={y} r={3.5} />}
        {packet && <g className="qn-device-head" style={packet.style}><path d={packet.d} transform={packet.transform} /></g>}
      </svg>
    </button>
  )
}

/** 这台设备正在用或将会用的连接。 */
function useDeviceRoute(device: Device): Connection {
  return useApp((s) => device.routes.find((conn) => conn.id === s.activeId) ?? pickRoute(s, device))
}

/** 单次往返耗时，超过 300 ms 时标黄，提示这条线路偏慢。 */
export function Latency({ ms }: { ms: number }) {
  return <span className={`text-[11px] whitespace-nowrap tabular-nums ${ms >= SLOW_LATENCY_MS ? 'text-qn-warn' : 'text-qn-muted'}`}>{ms} ms</span>
}

type MachineView = { tone: 'ok' | 'warn' | 'danger' | 'muted'; label: string; online: boolean }

/** 顶层机器卡片：只显示名称、状态和线路，点卡片进工作台，项目在那里查看。 */
function MachineCard({ device, index, focus, toggle, expanded, onMenu }: {
  device: Device; index: number; focus: string | null; toggle: () => void; expanded: boolean; onMenu: (id: string) => void
}) {
  const conn = useDeviceRoute(device)
  const paired = device.routes.find((item) => !item.accountNode)
  const current = useApp((s) => s.activeId === conn.id)
  const connected = useApp((s) => s.activeId === conn.id && gatewayAvailable(s))
  const probe = useApp((s) => s.connectionStatus[conn.id] ?? 'unknown')
  const repair = useApp((s) => s.needsRepair[conn.id])
  const versionError = useApp((s) => s.connectionVersionErrors[conn.id])
  const latency = useApp((s) => s.connectionLatencyMs[conn.id])
  const connecting = useConnecting(conn.id)
  const activate = useApp((s) => s.activate)
  const view: MachineView = repair ? { tone: 'danger', label: t('登录失败'), online: false }
    : versionError ? { tone: 'danger', label: t('版本不兼容'), online: false }
      : connected ? { tone: 'ok', label: t('已连接'), online: true }
        : connecting ? { tone: 'warn', label: t('连接中…'), online: false }
        : probe === 'online' ? { tone: 'ok', label: t('在线'), online: true }
          : probe === 'offline' || probe === 'mismatch' ? { tone: 'muted', label: t('离线'), online: false }
            : { tone: 'warn', label: t('检测中…'), online: false }
  const { flow, route: backgroundRoute } = useMachineActivity(conn, expanded && view.online)
  const route = view.online ? (connected || !backgroundRoute ? routeOf(conn) : backgroundRoute) : null
  const Icon = deviceIcon(device)
  return (
    <section className="qn-machine" aria-label={device.name} data-dim={focus && focus !== device.id || undefined}>
      <MachineWire state={connected && route ? route : connecting ? 'connecting' : view.online ? 'online' : 'offline'} flow={flow}
        name={device.name} index={index} focused={focus === device.id} toggle={toggle} />
      <div className="qn-device-card" data-current={current || undefined}
        data-offline={!view.online && view.tone === 'muted' || undefined}>
        <button type="button" className="qn-row-trigger" onClick={() => void activate(conn.id, 'workspace')}>
          <span className="qn-device-icon">
            <Icon size={20} strokeWidth={1.8} aria-hidden />
            <StatusDot tone={view.tone} label={view.label} />
          </span>
          <span className="qn-row-copy qn-connection-details">
            <span className="qn-list-primary qn-device-name qn-clamp-2">{device.name}</span>
            <span className="qn-connection-status">
              {flow === 'idle' ? <Badge tone={view.tone}>{view.label}</Badge> : (
                <span className={`qn-flow-label qn-flight-${flow}`}>
                  {flow === 'send' ? t('发送中') : t('回复中')}
                </span>
              )}
              {route && <span className="text-qn-muted">{route === 'hub' ? 'Hub' : t('直连')}</span>}
              {view.online && latency != null && <Latency ms={latency} />}
            </span>
          </span>
        </button>
        {paired && <HoldMenuButton row=".qn-device-card" variant="ghost" className="qn-list-action qn-connection-menu" aria-haspopup="dialog"
          onClick={() => onMenu(paired.id)} aria-label={t('{name} 的设备操作', { name: device.name })}><Ellipsis size={20} aria-hidden /></HoldMenuButton>}
      </div>
    </section>
  )
}

function deviceLabel(device: Device, devices: Device[]) {
  // 旧版电脑不告知自己是哪个节点，无法合并，名称相同时标出来。
  return !device.node && devices.some((item) => item.node && item.name === device.name)
    ? t('{name}（配对）', { name: device.name }) : device.name
}

export function DeviceSort({ devices }: { devices: Device[] }) {
  return <DeviceSortDialog devices={devices} itemKey={(item) => item.id} icon={deviceIcon}
    label={(device) => deviceLabel(device, devices)} onChange={(items) => saveDeviceOrder(items.map((item) => item.id))} />
}

export function DeviceSortDialog<T>({ devices, itemKey, icon, label, onChange }: {
  devices: T[]
  itemKey: (item: T) => string
  icon: (item: T) => typeof ComputerIcon
  label: (item: T) => string
  onChange: (items: T[]) => void
}) {
  const [open, setOpen] = useState(false)
  if (devices.length < 2) return null
  const move = (from: number, to: number) => {
    if (to >= 0 && to < devices.length) onChange(reorder(devices, from, to))
  }
  return <>
    <Button variant="ghost" className="shrink-0" aria-haspopup="dialog" onClick={() => setOpen(true)}>{t('排序')}</Button>
    {open && <Dialog title={t('设备排序')} onClose={() => setOpen(false)}>
      <p className="qn-hint mb-3">{t('长按右侧手柄上下拖动，顺序仅保存在本设备。')}</p>
      <div className="qn-scroll max-h-[55dvh] overflow-y-auto overscroll-contain">
        <SortableList items={devices} itemKey={itemKey} label={t('设备排序')} handle="[data-device-grip]"
          onMove={move}>
          {(device) => {
            const Icon = icon(device)
            const name = label(device)
            return <div className="flex min-h-13 items-center gap-3 pl-4">
              <Icon size={20} aria-hidden />
              <span className="min-w-0 flex-1 truncate">{name}</span>
              <button type="button" data-device-grip className="grid size-12 place-items-center text-qn-muted"
                aria-label={t('调整 {name} 的位置', { name })} aria-keyshortcuts="ArrowUp ArrowDown"
                onTouchStart={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                  event.preventDefault()
                  const index = devices.indexOf(device)
                  move(index, index + (event.key === 'ArrowUp' ? -1 : 1))
                }}>
                <GripVertical size={20} aria-hidden />
              </button>
            </div>
          }}
        </SortableList>
      </div>
      <Button className="mt-3 w-full" onClick={() => setOpen(false)}>{t('完成')}</Button>
    </Dialog>}
  </>
}

export function AccountMachines({ onMenu }: { onMenu: (connectionId: string) => void }) {
  const panelId = useId()
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(collapsedKey) === '1' } catch { return false }
  })
  const toggle = () => {
    setCollapsed(!collapsed)
    try { localStorage.setItem(collapsedKey, collapsed ? '0' : '1') } catch { /* 存储不可用时仍可在当前页折叠。 */ }
  }
  const activeId = useApp((s) => s.activeId)
  const devices = useDevices()
  const machines = devices.filter((device) => device.node)
  const online = useApp((s) => machines.filter((device) => device.routes.some((conn) =>
    !s.needsRepair[conn.id] && !s.connectionVersionErrors[conn.id] &&
    (conn.id === s.activeId && gatewayAvailable(s) || s.connectionStatus[conn.id] === 'online'))).length)
  const joined = useAccount((s) => s.accountId !== null)
  const removed = useAccount((s) => s.removed)
  const [selected, setSelected] = useState<string | null>(null)
  const focus = machines.some((device) => device.id === selected) ? selected : null
  if (!joined) return null
  const hasMachines = machines.length > 0
  return (
    <div className="qn-machines-group">
      <div className="flex items-center">
        <h2 className="min-w-0 flex-1">
          <button type="button" className="qn-machines-root qn-pressable" disabled={!hasMachines}
            aria-expanded={hasMachines ? !collapsed : undefined} aria-controls={hasMachines ? panelId : undefined} onClick={toggle}>
            {t('我的设备')}
            {hasMachines && <>
              <span className="ml-auto font-normal tabular-nums">{t('{online}/{total} 在线', { online, total: machines.length })}</span>
              <ChevronDown size={18} aria-hidden />
            </>}
          </button>
        </h2>
        <DeviceSort devices={devices} />
      </div>
      {hasMachines && <div id={panelId} className="qn-machines-panel" inert={collapsed}>
        <div className="overflow-hidden">
          <div className="qn-machines qn-device-map">
            <span className="qn-machines-phone" aria-hidden>
              <PhoneIcon size={26} />
              <small className="qn-phone-label">{t('这台手机')}</small>
              <small className="qn-device-label">{t('这台设备')}</small>
            </span>
            {machines.map((device, index) => <MachineCard key={device.id} device={device} index={index} onMenu={onMenu} expanded={!collapsed}
              focus={focus} toggle={() => setSelected(focus === device.id ? null : device.id)} />)}
          </div>
        </div>
      </div>}
      {removed ? <Note tone="warn" message={t('这台手机已被移出账户。需要继续使用时，请在电脑上重新生成加入码并扫码。')} />
        : !hasMachines && <Note message={t('账户里还没有设备。请在电脑的「设置 → 远程访问 → 我的设备」中添加。')} />}
    </div>
  )
}

/** 切换栏和设备弹层共用：这台设备的状态，以及点它时要做的事。 */
function useMachineSwitch(device: Device) {
  const conn = useDeviceRoute(device)
  const current = useApp((s) => s.activeId === conn.id)
  const connected = useApp((s) => s.activeId === conn.id && gatewayAvailable(s))
  const connecting = useConnecting(conn.id)
  const probe = useApp((s) => s.connectionStatus[conn.id])
  const repair = useApp((s) => Boolean(s.needsRepair[conn.id]))
  const versionError = useApp((s) => Boolean(s.connectionVersionErrors[conn.id]))
  const route = connected ? routeOf(conn) : null
  const activate = useApp((s) => s.activate)
  const failed = repair || versionError
  const tone: MachineView['tone'] = failed ? 'danger' : connected ? 'ok' : connecting ? 'warn' : probe === 'online' ? 'ok' : 'muted'
  const label = repair ? t('登录失败') : versionError ? t('版本不兼容')
    : route ? (route === 'hub' ? 'Hub' : t('直连'))
      : connecting ? t('连接中…')
        : current ? t('未连接')
          : probe === 'online' ? t('在线')
            : probe === 'offline' || probe === 'mismatch' ? t('离线') : t('检测中…')
  return {
    current, tone, label,
    select: () => {
      // 临时用着账户连接时，配对连接恢复后点一下就换回去。
      const app = useApp.getState()
      const next = pickRoute(app, device)
      const switched = next.id !== app.activeId
      if (!app.needsRepair[next.id]) {
        // 先标记这次选择，复用事件流时 activate 可能同步通知目标已就绪。
        const pending = useWorkspace.getState().deviceRefresh
        useWorkspace.setState({ deviceRefresh: {
          desktopId: next.id,
          switched: switched || (pending?.desktopId === next.id && pending.switched),
          dueAt: Date.now() + DEVICE_REFRESH_DELAY_MS,
        } })
      }
      // 留在当前列表，不跳进那台机器上次打开的对话。
      if (switched || failed) void activate(next.id, 'workspace', { restore: false })
      else if (!app.eventsConnected && !connecting) void app.retryRecovery(false)
    },
  }
}

type NamedDevice = { device: Device; name: string }

/** 只有当前设备用文字写出线路或连接状态，其他设备用圆点表示，留出位置给名称。 */
function MachineTab({ device, name }: NamedDevice) {
  const { current, tone, label, select } = useMachineSwitch(device)
  return (
    <button type="button" className="qn-machine-tab" data-tone={tone} aria-pressed={current} onClick={select}>
      <StatusDot tone={tone} label={current ? undefined : label} />
      <span className="qn-machine-tab-name">{name}</span>
      {current && <small>{label}</small>}
    </button>
  )
}

function MachineOption({ device, name, onDone }: NamedDevice & { onDone: () => void }) {
  const { current, tone, label, select } = useMachineSwitch(device)
  const Icon = deviceIcon(device)
  return (
    <button type="button" className="qn-row qn-project-filter-option" aria-pressed={current} onClick={() => { select(); onDone() }}>
      <span className="qn-project-host-icon"><Icon size={16} aria-hidden /></span>
      <span className="min-w-0 flex-1 break-words">{name}</span>
      <Badge tone={tone}>{label}</Badge>
      <Check size={18} className={`shrink-0 text-qn-accent${current ? '' : ' invisible'}`} aria-hidden />
    </button>
  )
}

function MachineTabs({ items, activeKey }: { items: NamedDevice[]; activeKey: string | undefined }) {
  const nav = useRef<HTMLElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const [overflowing, setOverflowing] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const track = nav.current
    const scroll = tabs.current
    if (!track || !scroll) return
    const update = () => {
      // 与整条轨道的宽度比较，不受「全部设备」按钮占位影响，避免按钮反复出现和消失。
      setOverflowing(scroll.scrollWidth > track.clientWidth + 1)
      scroll.toggleAttribute('data-more-before', scroll.scrollLeft > 1)
      scroll.toggleAttribute('data-more-after', scroll.scrollLeft + scroll.clientWidth < scroll.scrollWidth - 1)
    }
    update()
    scroll.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(track)
    observer?.observe(scroll)
    // 名称和状态文字变化时轨道宽度不变，需要单独观察每一项。
    for (const tab of scroll.children) observer?.observe(tab)
    return () => {
      scroll.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [items])
  useEffect(() => {
    // 只滚动设备栏，scrollIntoView 会把刚恢复阅读位置的外层列表也带回顶部。
    const scroll = tabs.current
    const selected = scroll?.querySelector('[aria-pressed="true"]')
    if (!scroll || !selected || !overflowing) return
    const bounds = scroll.getBoundingClientRect()
    const item = selected.getBoundingClientRect()
    scroll.scrollLeft += item.left - bounds.left + (item.width - bounds.width) / 2
  }, [activeKey, overflowing])
  return (
    <nav ref={nav} className="qn-machine-switcher" aria-label={t('切换设备')}>
      <div ref={tabs} className="qn-machine-tabs">
        {items.map((item) => <MachineTab key={item.device.id} {...item} />)}
      </div>
      {overflowing && <button type="button" className="qn-machine-all" aria-label={t('全部设备')} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(true)}><ChevronDown size={18} aria-hidden /></button>}
      {open && <Dialog title={t('切换设备')} onClose={() => setOpen(false)}>
        <div className="qn-project-host-list" role="group" aria-label={t('全部设备')}>
          {items.map((item) => <MachineOption key={item.device.id} {...item} onDone={() => setOpen(false)} />)}
        </div>
      </Dialog>}
    </nav>
  )
}

/** 会话、项目和用量页顶部、对话列表底部的机器切换栏，只有一台时不显示。 */
export function MachineSwitcher({ notice = true }: { notice?: boolean }) {
  const connections = useApp((s) => s.connections)
  const activeId = useApp((s) => s.activeId)
  const connected = useApp(gatewayAvailable)
  const connecting = useConnecting(activeId ?? '')
  const current = connections.find((conn) => conn.id === activeId)
  const devices = useDevices()
  const items = useMemo(() => devices.map((device) => ({
    device,
    name: deviceLabel(device, devices),
  })), [devices])
  if (devices.length < 2) return null
  return (<>
    <MachineTabs items={items} activeKey={devices.find((device) => device.routes.some((conn) => conn.id === activeId))?.id} />
    {notice && current && !connected && !connecting && <p className="qn-machine-notice" role="status">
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
        <p className="mb-4 text-sm text-qn-muted">{t('退出后，这台手机上的账户设备和缓存的对话会被移除。要彻底取消访问权限，还需在电脑上移除这台手机。')}</p>
        {error && <div className="mb-3"><Note message={error} tone="error" /></div>}
        <div className="flex gap-2">
          <Button className="flex-1" disabled={leaving} onClick={() => setOpen(false)}>{t('取消')}</Button>
          <Button className="flex-1" variant="danger" disabled={leaving} onClick={() => void leave()}><LogOut size={16} aria-hidden />{t('退出账户')}</Button>
        </div>
      </Dialog>}
    </>
  )
}
