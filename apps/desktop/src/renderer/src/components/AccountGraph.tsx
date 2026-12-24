import { useState } from 'react'
import { t } from '@qn/codex-client'
import { Monitor, Network, Server, Smartphone, type LucideIcon } from 'lucide-react'
import type { AccountClient, AccountLinkVia, AccountMachine } from '../../../shared/backendApi'

const ROW = 56
const HUB_ROW = 44
/** 与 styles.css 中 qn-graph-flow 的周期一致。 */
const FLOW_MS = 3200

type LinkKind = 'direct' | 'hub' | 'local' | 'unknown'
type GraphLink = { key: string; client: string; machine: string; kind: LinkKind; path: string }

const kindOf = (via: AccountLinkVia | undefined): LinkKind =>
  via === 'lan' ? 'direct' : via === 'hub' ? 'hub' : via ? 'local' : 'unknown'
const kindText = (kind: LinkKind) => kind === 'direct' ? t('直连') : kind === 'hub' ? t('经 Hub')
  : kind === 'local' ? t('本机或 SSH') : t('线路未知')
const LEGEND: LinkKind[] = ['direct', 'hub', 'local', 'unknown']

/** 横向取百分比、纵向取像素，连线列变宽时不用重新测量。经 Hub 的线都穿过底部的 Hub 节点。 */
export function graphLinks(clients: AccountClient[], machines: AccountMachine[]): GraphLink[] {
  const hubY = Math.max(clients.length, machines.length) * ROW + HUB_ROW / 2
  const center = (index: number) => index * ROW + ROW / 2
  return machines.flatMap((machine, to) => machine.links.flatMap((link): GraphLink[] => {
    const from = clients.findIndex((client) => client.memberId === link.memberId)
    if (from < 0) return []
    const [y1, y2, kind] = [center(from), center(to), kindOf(link.via)]
    return [{
      key: `${link.memberId}:${machine.memberId}`, client: link.memberId, machine: machine.memberId, kind,
      path: kind === 'hub' ? `M0 ${y1}C30 ${y1} 25 ${hubY} 50 ${hubY}C75 ${hubY} 70 ${y2} 100 ${y2}` : `M0 ${y1}C50 ${y1} 50 ${y2} 100 ${y2}`,
    }]
  }))
}

/** 底线加一段沿连接方向走过的光。 */
function GraphLine({ link, state }: { link: GraphLink; state: 'lit' | 'dim' | undefined }) {
  // 各条线出现的时间不同，用同一时钟对齐，光段才会一起出发、一起停。
  const [delay] = useState(() => -(performance.now() % FLOW_MS))
  return (
    <g className="qn-graph-link" data-kind={link.kind} data-state={state}>
      <path d={link.path} />
      <path d={link.path} className="qn-graph-flow" style={{ animationDelay: `${delay}ms` }} />
    </g>
  )
}

function GraphNode({ icon: Icon, name, detail, state, dim, onFocus }: {
  icon: LucideIcon; name: string; detail: string; state: 'live' | 'idle' | 'offline'; dim: boolean; onFocus: (active: boolean) => void
}) {
  return (
    <li className="qn-graph-node" data-state={state} data-dim={dim || undefined}
      onPointerEnter={() => onFocus(true)} onPointerLeave={() => onFocus(false)}>
      <Icon size={16} className="shrink-0 text-qn-muted" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui text-qn-text">{name}</span>
        <span className="block truncate text-ui-sm text-qn-muted">{detail}</span>
      </span>
      <span className="qn-graph-dot" aria-hidden />
    </li>
  )
}

/** 左边是手机和电脑，右边是机器。只画此刻真实存在的连接。 */
export function AccountGraph({ clients, machines }: { clients: AccountClient[]; machines: AccountMachine[] }) {
  const [focus, setFocus] = useState<string | null>(null)
  const links = graphLinks(clients, machines)
  const rows = Math.max(clients.length, machines.length)
  const viaHub = links.some((link) => link.kind === 'hub')
  const height = rows * ROW + (viaHub ? HUB_ROW : 0)
  const lit = (link: GraphLink) => !focus || link.client === focus || link.machine === focus
  const dim = (id: string) => focus !== null && id !== focus && !links.some((link) => lit(link) && (link.client === id || link.machine === id))
  const own = (name: string, self: boolean) => self ? t('{name}（本机）', { name }) : name
  const nameOf = (id: string) => clients.find((item) => item.memberId === id)?.name ?? machines.find((item) => item.memberId === id)?.name ?? ''
  const kinds = LEGEND.filter((kind) => links.some((link) => link.kind === kind))
  return (
    <section className="space-y-2" aria-label={t('连接关系')}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 className="text-ui font-medium text-qn-text">{t('连接关系')}</h3>
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-ui-sm text-qn-muted" aria-hidden>
          {kinds.map((kind) => <li key={kind} className="flex items-center gap-1.5"><i className="qn-graph-key" data-kind={kind} />{kindText(kind)}</li>)}
        </ul>
      </div>
      <div className="qn-graph">
        <ul aria-label={t('手机与电脑')}>
          {clients.map((client) => {
            const count = links.filter((link) => link.client === client.memberId).length
            return <GraphNode key={client.memberId} icon={client.kind === 'phone' ? Smartphone : Monitor} name={own(client.name, client.self)}
              detail={count ? t('已连 {count} 台设备', { count }) : t('未连接设备')} state={count ? 'live' : 'idle'}
              dim={dim(client.memberId)} onFocus={(active) => setFocus(active ? client.memberId : null)} />
          })}
        </ul>
        <div className="relative" style={{ height }} aria-hidden>
          <svg className="absolute inset-0 size-full" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none">
            {links.map((link) => <GraphLine key={`${link.key}:${link.kind}`} link={link}
              state={!lit(link) ? 'dim' : focus ? 'lit' : undefined} />)}
          </svg>
          {viaHub && <span className="qn-graph-hub" style={{ height: 28, bottom: (HUB_ROW - 28) / 2 }}><Network size={14} />Hub</span>}
        </div>
        <ul aria-label={t('可连接的设备')}>
          {machines.map((machine) => {
            const count = links.filter((link) => link.machine === machine.memberId).length
            return <GraphNode key={machine.memberId} icon={machine.local ? Monitor : Server} name={own(machine.name, machine.local)}
              detail={!machine.online ? t('离线') : count ? t('已连 {count} 台设备', { count }) : t('暂无设备连接')}
              state={!machine.online ? 'offline' : count ? 'live' : 'idle'}
              dim={dim(machine.memberId)} onFocus={(active) => setFocus(active ? machine.memberId : null)} />
          })}
        </ul>
      </div>
      <ul className="sr-only">
        {links.map((link) => <li key={link.key}>{t('{client} 连着 {machine}：{route}', {
          client: nameOf(link.client), machine: nameOf(link.machine), route: kindText(link.kind),
        })}</li>)}
      </ul>
    </section>
  )
}
