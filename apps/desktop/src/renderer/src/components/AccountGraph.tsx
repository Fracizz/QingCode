import { useCallback, useEffect, useState } from 'react'
import { t, watchDeviceActivity, type DeviceFlow } from '@qn/codex-client'
import { ArrowLeft, ArrowRight, Monitor, Network, Server, Smartphone, type LucideIcon } from 'lucide-react'
import type { AccountClient, AccountLinkVia, AccountMachine } from '../../../shared/backendApi'
import { call } from '../lib/backend'

const ROW = 56
const HUB_ROW = 44

type LinkKind = 'direct' | 'hub' | 'local' | 'unknown'
type GraphDevice = { id: string; name: string; self: boolean; client?: AccountClient; machine?: AccountMachine }
type GraphLink = { key: string; from: string; to: string; kind: LinkKind; path: string; self: boolean; active: boolean }

const kindOf = (via: AccountLinkVia | undefined): LinkKind =>
  via === 'lan' ? 'direct' : via === 'hub' ? 'hub' : via ? 'local' : 'unknown'
const kindText = (kind: LinkKind) => kind === 'direct' ? t('直连') : kind === 'hub' ? t('经 Hub')
  : kind === 'local' ? t('本机或 SSH') : t('线路未知')
const LEGEND: LinkKind[] = ['direct', 'hub', 'local', 'unknown']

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

/** 横向取百分比、纵向取像素，连线列变宽时不用重新测量。经 Hub 的线都穿过底部的 Hub 节点，同一列之间的线向内拱出。 */
export function graphLinks([left, right]: [GraphDevice[], GraphDevice[]]): GraphLink[] {
  const hubY = Math.max(left.length, right.length) * ROW + HUB_ROW / 2
  const placed = [left, right].flatMap((column, side) => column.map((device, index) => ({ device, x: side * 100, y: index * ROW + ROW / 2 })))
  const toward = (x: number, distance: number) => x === 0 ? distance : 100 - distance
  return placed.flatMap(({ device: target, x: x2, y: y2 }) => (target.machine?.links ?? []).flatMap((link): GraphLink[] => {
    const source = placed.find(({ device }) => device.client?.memberId === link.memberId)
    // 电脑连着自己的节点，不算设备间的连接。
    if (!source || source.device === target) return []
    const { x: x1, y: y1 } = source
    const kind = kindOf(link.via)
    const bend = x1 === x2 ? 40 : 50
    return [{
      key: `${source.device.id}:${target.id}`, from: source.device.id, to: target.id, kind,
      self: source.device.client?.self === true, active: link.chatActive === true,
      path: kind === 'hub'
        ? `M${x1} ${y1}C${toward(x1, 30)} ${y1} ${toward(x1, 25)} ${hubY} 50 ${hubY}C${toward(x2, 25)} ${hubY} ${toward(x2, 30)} ${y2} ${x2} ${y2}`
        : `M${x1} ${y1}C${toward(x1, bend)} ${y1} ${toward(x2, bend)} ${y2} ${x2} ${y2}`,
    }]
  }))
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

function GraphNode({ icon: Icon, name, detail, state, dim, onFocus, activity, left }: {
  icon: LucideIcon; name: string; detail: string; state: 'live' | 'idle' | 'offline'; dim: boolean; onFocus: (active: boolean) => void
  activity?: ActiveLink; left: boolean
}) {
  // 本机也可能是左列的目标，箭头跟随目标一侧的连线方向。
  const Arrow = (activity?.flow === 'send') !== left ? ArrowRight : ArrowLeft
  return (
    <li className="qn-graph-node" data-state={state} data-dim={dim || undefined}
      onPointerEnter={() => onFocus(true)} onPointerLeave={() => onFocus(false)}>
      <Icon size={16} className="shrink-0 text-qn-muted" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui text-qn-text">{name}</span>
        {activity && (
          <span className="qn-flow-label" data-kind={activity.kind}>
            <Arrow size={13} strokeWidth={2.5} aria-hidden />
            {activity.flow === 'send' ? t('发送中') : t('回复中')}
          </span>
        )}
        <span className={activity ? 'sr-only' : 'block truncate text-ui-sm text-qn-muted'}>{detail}</span>
      </span>
      <span className="qn-graph-dot" aria-hidden />
    </li>
  )
}

/** 只画此刻真实存在的连接。 */
export function AccountGraph({ clients, machines }: { clients: AccountClient[]; machines: AccountMachine[] }) {
  const [focus, setFocus] = useState<string | null>(null)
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
  const routes = graphLinks(columns)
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
  const viaHub = links.some((link) => link.kind === 'hub')
  const height = rows * ROW + (viaHub ? HUB_ROW : 0)
  const lit = (link: GraphLink) => !focus || link.from === focus || link.to === focus
  const dim = (id: string) => focus !== null && id !== focus && !links.some((link) => lit(link) && (link.from === id || link.to === id))
  const nameOf = (id: string) => [...left, ...right].find((item) => item.id === id)?.name ?? ''
  const kinds = LEGEND.filter((kind) => links.some((link) => link.kind === kind))
  const renderDevice = ({ id, name, self, client, machine }: GraphDevice) => {
    // 两台电脑互相连着时只算一台。
    const count = new Set(links.flatMap((link) => link.from === id ? [link.to] : link.to === id ? [link.from] : [])).size
    const offline = machine !== undefined && !machine.online && !count
    const active = links.filter((link) => link.to === id && link.flow !== 'idle' && lit(link))
    return <GraphNode key={id} activity={active.find((link) => link.self) ?? active[0]}
      left={left.some((device) => device.id === id)}
      icon={client?.kind === 'phone' ? Smartphone : client || self ? Monitor : Server} name={self ? t('{name}（本机）', { name }) : name}
      detail={offline ? t('离线') : count ? t('已连 {count} 台设备', { count }) : machine ? t('暂无设备连接') : t('未连接设备')}
      state={offline ? 'offline' : count ? 'live' : 'idle'}
      dim={dim(id)} onFocus={(active) => setFocus(active ? id : null)} />
  }
  // 只有一台电脑、没有手机时没有关系可画。
  if (!left.length) return null
  return (
    <section className="space-y-2" aria-label={t('连接关系')}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 className="text-ui font-medium text-qn-text">{t('连接关系')}</h3>
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-ui-sm text-qn-muted" aria-hidden>
          {kinds.map((kind) => <li key={kind} className="flex items-center gap-1.5"><i className="qn-graph-key" data-kind={kind} />{kindText(kind)}</li>)}
        </ul>
      </div>
      {[...new Set(targets.values())].map((id) => <TargetActivity key={id} targetId={id} update={update} />)}
      <div className="qn-graph">
        <ul aria-label={t('手机与电脑')}>
          {left.map(renderDevice)}
        </ul>
        <div className="relative" style={{ height }} aria-hidden>
          <svg className="absolute inset-0 size-full" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none">
            {links.map((link) => (
              <g key={link.key} className="qn-graph-link" data-kind={link.kind} data-flow={link.flow} data-dim={!lit(link) || undefined}>
                <path d={link.path} />
                <path d={link.path} pathLength={100} className="qn-device-flow" />
                {link.flow !== 'idle' && <path d={link.path} pathLength={100} className="qn-device-flow qn-device-head" />}
              </g>
            ))}
          </svg>
          {viaHub && <span className="qn-graph-hub" style={{ height: 28, bottom: (HUB_ROW - 28) / 2 }}><Network size={14} />Hub</span>}
        </div>
        <ul aria-label={t('可连接的设备')}>
          {right.map(renderDevice)}
        </ul>
      </div>
      <ul className="sr-only">
        {links.map((link) => <li key={link.key}>{t('{client} 连着 {machine}：{route}', {
          client: nameOf(link.from), machine: nameOf(link.to), route: kindText(link.kind),
        })}</li>)}
      </ul>
    </section>
  )
}
