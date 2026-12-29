import { t } from '@qn/codex-client'
import { groupDevices, type Device } from './devices'
import { normalizeFingerprint } from './link'
import { connectionName } from './names'
import type { Connection } from './types'

export type HubDevice = {
  id: string
  name: string
  host: string
  port: number
  fingerprint: string
  online: boolean
  lastSeenAt: number
  bytes: number
  user?: string
}

export type HubRoute = {
  device: HubDevice
  connection?: Connection
  active?: Connection
  viaHub: boolean
}

export type HubRow = {
  key: string
  name: string
  primary: HubRoute
  routes: HubRoute[]
  bytes: number
}

function sameEndpoint(connection: Connection, device: HubDevice): boolean {
  return connection.host === device.host && connection.port === device.port
}

const rank = (route: HubRoute) => route.active ? 0 : route.device.online ? 1 : 2

function compareRoutes(a: HubRoute, b: HubRoute): number {
  return rank(a) - rank(b) || (rank(a) === 2 ? b.device.lastSeenAt - a.device.lastSeenAt : 0)
}

// 旧版电脑可能没有告知节点关系。只用名称区分显示，不据此合并设备或复用连接。
function distinguishNames(rows: HubRow[]) {
  const byName = new Map<string, HubRow[]>()
  for (const row of rows) {
    const key = [row.primary.device.user, row.name].join('/')
    const matches = byName.get(key) ?? []
    matches.push(row)
    byName.set(key, matches)
  }
  for (const matches of byName.values()) {
    if (matches.length < 2) continue
    const paired = matches.find(({ primary }) => primary.connection && !primary.connection.accountNode)
    if (matches.length === 2 && paired && matches.some(({ primary }) => primary.connection?.accountNode)) {
      paired.name = t('{name}（配对）', { name: paired.name })
    } else {
      for (const row of matches) row.name += ' · ' + row.primary.device.id.slice(0, 8)
    }
  }
}

/** Hub 按共享发放 id。用本机已知的配对关系归并节点，同一证书的多次登记也只算一台。 */
export function groupHubDevices(devices: HubDevice[], connections: Connection[], activeId: string | null): HubRow[] {
  const nodes = new Map<string, Device>()
  const byFingerprint = new Map<string, Connection[]>()
  for (const machine of groupDevices(connections)) {
    for (const conn of machine.routes) {
      const fp = normalizeFingerprint(conn.fp)
      if (!fp) continue
      if (machine.node) nodes.set(fp, machine)
      const saved = byFingerprint.get(fp) ?? []
      saved.push(conn)
      byFingerprint.set(fp, saved)
    }
  }
  const active = connections.find((conn) => conn.id === activeId)
  const candidates: HubRoute[] = []
  const groups = new Map<string, HubRow>()
  for (const device of devices) {
    const fp = normalizeFingerprint(device.fingerprint)
    const matches = fp ? byFingerprint.get(fp) : undefined
    const connection = matches?.find((conn) => sameEndpoint(conn, device)) ?? matches?.[0]
    const machine = fp ? nodes.get(fp) : undefined
    const identity = machine ? 'node:' + machine.id : fp ? 'fp:' + fp : 'id:' + device.id
    const key = [device.user, identity].join('/')
    const route = { device, connection, viaHub: false }
    if (active && matches?.includes(active)) candidates.push(route)
    const row: HubRow = groups.get(key) ?? {
      key, name: machine?.name || connectionName(connection?.name.trim() || device.name), primary: route, routes: [], bytes: 0,
    }
    row.routes.push(route)
    row.bytes += device.bytes
    groups.set(key, row)
  }

  const rows = [...groups.values()]
  // 多次登记可共用证书。只标记实际使用的地址，局域网连接优先匹配在线的 Hub 地址。
  if (active) {
    const current = candidates.find(({ device }) => sameEndpoint(active, device))
      ?? candidates.find(({ device }) => device.online) ?? candidates[0]
    if (current) {
      current.active = active
      current.connection = active
      current.viaHub = sameEndpoint(active, current.device)
    }
  }
  for (const row of rows) {
    row.routes.sort((a, b) => compareRoutes(a, b) || Number(!!a.connection?.accountNode) - Number(!!b.connection?.accountNode))
    row.primary = row.routes[0]!
  }
  distinguishNames(rows)
  return rows.sort((a, b) => compareRoutes(a.primary, b.primary))
}
