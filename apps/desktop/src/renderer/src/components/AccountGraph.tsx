import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t, watchDeviceActivity, type DeviceFlow } from '@qn/codex-client'
import { devicePacket } from '@qn/codex-client/browser/deviceFlow'
import { ArrowDownLeft, ArrowDownRight, ArrowUpLeft, ArrowUpRight, type LucideIcon } from 'lucide-react'
import type { AccountClient, AccountLinkVia, AccountMachine } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { ComputerIcon, HubIcon, PhoneIcon, ServerIcon } from './deviceIcons'

const ROW = 80
const HUB_ROW = 44

type LinkKind = 'direct' | 'hub' | 'local' | 'unknown'
type GraphDevice = { id: string; name: string; self: boolean; client?: AccountClient; machine?: AccountMachine }
type GraphLink = { key: string; from: string; to: string; kind: LinkKind; via?: AccountLinkVia; path: string; startY: number; endY: number; sameSide: boolean; self: boolean; active: boolean }

const kindOf = (via: AccountLinkVia | undefined): LinkKind =>
  via === 'lan' ? 'direct' : via === 'hub' ? 'hub' : via ? 'local' : 'unknown'
const kindText = ({ via }: GraphLink) => via === 'lan' ? t('直连') : via === 'hub' ? t('经 Hub')
  : via === 'ssh' ? 'SSH' : via === 'local' ? t('本机') : t('线路未知')

/**
 * 每台设备只出现一次：电脑的客户端和节点合成一个。左边是手机和这台电脑，右边是其他设备。
 * 只有这一台电脑时它放右边，手机的连线才有去处。
 */
export function graphColumns(clients: AccountClient[], machines: AccountMachine[]): [GraphDevice[], GraphDevice[]] {
  const devices = machines.map((machine): GraphDevice => {
    const client = clients.find((item) => item.memberId === machine.desktopId)
    return { id: machine.memberId, name: machine.name, self: machine.local, machine, ...(client ? { client } : {}) }
  })
  const others = clients.filter((client) => !devices.some((device) => device.client === client))
    .map((client): GraphDevice => ({ id: client.memberId, name: client.name, self: client.self, client }))
  const local = devices.filter((device) => device.self)
  const remote = devices.filter((device) => !device.self)
  return remote.length ? [[...others, ...local], remote] : [others, local]
}

/** 连线使用实际像素坐标，避免关系图列宽变化时小图标被横向拉伸。 */
export function graphLinks([left, right]: [GraphDevice[], GraphDevice[]], width = 100): GraphLink[] {
  const rows = Math.max(left.length, right.length)
  const placed = [left, right].flatMap((column, side) => column.map((device, index) => ({
    device, x: side * width, y: (index + 0.5) * rows * ROW / column.length,
  })))
  const toward = (x: number, fraction: number) => x === 0 ? width * fraction : width * (1 - fraction)
  return placed.flatMap(({ device: target, x: x2, y: y2 }) => (target.machine?.links ?? []).flatMap((link): GraphLink[] => {
    const source = placed.find(({ device }) => device.client?.memberId === link.memberId)
    if (!source || source.device === target) return []
    const { x: x1, y: y1 } = source
    const bend = x1 === x2 ? 0.4 : 0.5
    return [{
      key: `${source.device.id}:${target.id}`, from: source.device.id, to: target.id, kind: kindOf(link.via), via: link.via,
      self: source.device.client?.self === true, active: link.chatActive === true,
      startY: y1, endY: y2, sameSide: x1 === x2,
      path: `M${x1} ${y1}C${toward(x1, bend)} ${y1} ${toward(x2, bend)} ${y2} ${x2} ${y2}`,
    }]
  }))
}

function GraphWire({ link, dim, left, width, hubY }: {
  link: ActiveLink; dim: boolean; left: boolean; width: number; hubY?: number
}) {
  const x2 = left ? 0 : width
  const x1 = link.sameSide ? x2 : width - x2
  const { startY, endY, flow } = link
  const towardHub = (x: number) => width * (x ? 0.7 : 0.3)
  const path = hubY === undefined ? link.path
    : `M${x1} ${startY}C${towardHub(x1)} ${startY} ${towardHub(x1)} ${hubY} ${width / 2} ${hubY}`
      + `C${towardHub(x2)} ${hubY} ${towardHub(x2)} ${endY} ${x2} ${endY}`
  const packet = flow !== 'idle' ? devicePacket(flow, path) : null
  return (
    <g className="qn-graph-link" data-kind={link.kind} data-flow={flow} data-dim={dim || undefined}>
      <path d={path} className="qn-device-route" />
      <circle className="qn-device-port" cx={x1} cy={startY} r={3.5} />
      {!packet && <circle className="qn-device-pulse" cx={x2} cy={endY} r={9} />}
      <circle className="qn-device-port" cx={x2} cy={endY} r={3.5} />
      {packet && <g className="qn-device-head" style={packet.style}><path d={packet.body} /><path d={packet.detail} /></g>}
    </g>
  )
}

/** 同一目标只订阅一次，设备标签和所有连线共用结果。 */
function TargetActivity({ targetId, update }: { targetId: string; update: (id: string, flow: DeviceFlow) => void }) {
  useEffect(() => {
    const stop = watchDeviceActivity(targetId, (params) => call('server.req', {
      targetId, method: 'codex.status', params,
    }), document, (flow) => update(targetId, flow))
    return () => {
      stop()
      update(targetId, 'idle')
    }
  }, [targetId, update])
  return null
}

type ActiveLink = GraphLink & { flow: DeviceFlow }

function GraphNode({ icon: Icon, name, detail, route, state, self, dim, onFocus, activity, left, toggle, selected }: {
  icon: LucideIcon; name: string; detail: string; route?: string; state: 'live' | 'idle' | 'offline'; self: boolean; dim: boolean; onFocus: (active: boolean) => void
  activity?: ActiveLink; left: boolean; toggle: () => void; selected: boolean
}) {
  // 本机也可能是左列的目标，箭头跟随目标一侧的连线方向。
  const Arrow = activity?.flow === 'send' ? (left ? ArrowUpLeft : ArrowUpRight) : (left ? ArrowDownRight : ArrowDownLeft)
  return (
    <li className="qn-graph-node" data-state={state} data-dim={dim || undefined}>
      <button type="button" className="qn-device-card" data-current={self || undefined} data-offline={state === 'offline' || undefined}
        aria-pressed={selected} onClick={toggle}
        onPointerEnter={(e) => { if (e.pointerType !== 'touch') onFocus(true) }} onPointerLeave={() => onFocus(false)}>
        <span className="qn-device-icon">
          <Icon size={20} strokeWidth={1.8} aria-hidden />
          <span className="qn-graph-dot" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="qn-device-name block truncate text-ui">{name}</span>
          {activity && (
            <span className="qn-graph-activity">
              <span className={`qn-flow-label qn-flight-${activity.flow}`}>
                <Arrow size={12} strokeWidth={2.25} aria-hidden />
                {activity.flow === 'send' ? t('发送中') : t('回复中')}
              </span>
              <span className="truncate text-qn-muted">· {kindText(activity)}</span>
            </span>
          )}
          <span className={activity ? 'sr-only' : 'block truncate text-ui-sm text-qn-muted'}>
            {route ? <><span className="text-qn-ok">{detail}</span> · {route}</> : detail}
          </span>
        </span>
      </button>
    </li>
  )
}

/** 只画此刻真实存在的连接。 */
export function AccountGraph({ clients, machines }: { clients: AccountClient[]; machines: AccountMachine[] }) {
  const [hover, setHover] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const lane = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(100)
  const columns = graphColumns(clients, machines)
  const [left, right] = columns
  const [flows, setFlows] = useState(() => new Map<string, DeviceFlow>())
  const update = useCallback((id: string, flow: DeviceFlow) => {
    setFlows((prev) => {
      if ((prev.get(id) ?? 'idle') === flow) return prev
      const next = new Map(prev)
      if (flow === 'idle') next.delete(id)
      else next.set(id, flow)
      return next
    })
  }, [])
  const visible = left.length > 0
  useLayoutEffect(() => {
    const el = lane.current
    if (!el) return
    const measure = () => setWidth(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible])
  const routes = graphLinks(columns, width)
  const targets = new Map<string, string>()
  for (const machine of machines) {
    if (machine.targetId && routes.some((link) => link.to === machine.memberId) &&
      machine.links.some((link) => clients.some((client) => client.self && client.memberId === link.memberId))) {
      targets.set(machine.memberId, machine.targetId)
    }
  }
  const links: ActiveLink[] = routes.map((link) => {
    const target = targets.get(link.to)
    const flow = target ? flows.get(target) ?? 'idle' : link.active ? 'reply' : 'idle'
    return { ...link, flow: flow === 'send' && !link.self ? 'idle' : flow }
  })
  const rows = Math.max(left.length, right.length)
  const hubs = links.filter((link) => link.kind === 'hub')
  const hub = hubs[0]
  const mid = hub ? (hub.startY + hub.endY) / 2 : 0
  // 单条 Hub 线直接标注在线上，多条在中间汇合。中间已有其他线路经过时放到底部，避免看成也经 Hub。
  const several = hubs.length > 1 || hub?.sameSide === true
  const middle = several ? rows * ROW / 2 : mid
  const below = !!hub && links.some((link) =>
    link.kind !== 'hub' && Math.abs((link.startY + link.endY) / 2 - middle) < 28)
  const hubY = below ? rows * ROW + HUB_ROW / 2 : middle
  const valid = (id: string | null) => [...left, ...right].some((device) => device.id === id)
  const focus = valid(selected) ? selected : valid(hover) ? hover : null
  const lit = (link: GraphLink) => !focus || link.from === focus || link.to === focus
  const dim = (id: string) => focus !== null && id !== focus && !links.some((link) => lit(link) && (link.from === id || link.to === id))
  const nameOf = (id: string) => [...left, ...right].find((item) => item.id === id)?.name ?? ''
  const renderDevice = ({ id, name, self, client, machine }: GraphDevice) => {
    // 两台电脑互相连着时只算一台。
    const count = new Set(links.flatMap((link) => link.from === id ? [link.to] : link.to === id ? [link.from] : [])).size
    const offline = machine !== undefined && !machine.online && !count
    const incoming = links.filter((link) => link.to === id && lit(link))
    const active = incoming.filter((link) => link.flow !== 'idle')
    const route = incoming.length === 1 ? incoming[0] : undefined
    return <GraphNode key={id} activity={active.find((link) => link.self) ?? active[0]}
      left={left.some((device) => device.id === id)}
      icon={client?.kind === 'phone' ? PhoneIcon : client || self ? ComputerIcon : ServerIcon} name={self ? t('{name}（本机）', { name }) : name} self={self}
      route={route && count === 1 ? kindText(route) : undefined}
      detail={offline ? t('离线') : route && count === 1 ? t('已连接')
        : count ? t('已连 {count} 台设备', { count }) : machine ? t('暂无设备连接') : t('未连接设备')}
      state={offline ? 'offline' : count ? 'live' : 'idle'}
      dim={dim(id)} onFocus={(active) => setHover(active ? id : null)}
      selected={selected === id} toggle={() => setSelected(selected === id ? null : id)} />
  }
  // 只有一台电脑、没有手机时没有关系可画。
  if (!visible) return null
  return (
    <section className="space-y-2" aria-label={t('连接关系')}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 className="text-ui font-medium text-qn-text">{t('连接关系')}</h3>
        <ul className="qn-graph-key flex flex-wrap gap-x-3 gap-y-1 text-ui-sm text-qn-muted" aria-hidden>
          <li className="qn-flight-reply"><i />{t('回复中')}</li>
          <li className="qn-flight-send"><i />{t('发送中')}</li>
          <li><i />{t('已连接')}</li>
        </ul>
      </div>
      {[...new Set(targets.values())].map((id) => <TargetActivity key={id} targetId={id} update={update} />)}
      <div className="qn-graph qn-device-map" style={{ paddingBottom: below ? HUB_ROW : 0 }}>
        <ul aria-label={t('手机与电脑')}>
          {left.map(renderDevice)}
        </ul>
        <div ref={lane} className="relative" style={{ height: rows * ROW }} aria-hidden>
          <svg className="absolute inset-0 size-full overflow-visible">
            {links.map((link) => <GraphWire key={link.key} link={link} width={width}
              left={left.some((device) => device.id === link.to)} dim={!lit(link)}
              hubY={(several || below) && link.kind === 'hub' ? hubY : undefined} />)}
          </svg>
          {hub && <span className="qn-graph-hub" style={{ top: hubY }}><HubIcon size={14} />Hub</span>}
        </div>
        <ul aria-label={t('可连接的设备')}>
          {right.map(renderDevice)}
        </ul>
      </div>
      <ul className="sr-only">
        {links.map((link) => <li key={link.key}>{t('{client} 连着 {machine}：{route}', {
          client: nameOf(link.from), machine: nameOf(link.to), route: kindText(link),
        })}</li>)}
      </ul>
    </section>
  )
}
