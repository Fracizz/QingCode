// 同一台电脑可能既单独配对、又在账户里。这里把它们合成一台设备，并决定走哪条连接。
import { t } from '@qn/codex-client'
import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { useHubComputers } from './hubComputers'
import { connectionName } from './names'
import { useApp, type AppState } from './store'
import type { Connection, Target } from './types'

export type Device = {
  id: string
  name: string
  /** 配对连接在前：经电脑还能访问它的 SSH 主机，优先使用 */
  routes: Connection[]
  node?: Connection
}

/** 按连接列表的顺序分组。电脑没有告知对应节点时（旧版本）各自成一台。 */
export function groupDevices(connections: readonly Connection[]): Device[] {
  const nodes = new Map(connections.flatMap((conn) => conn.accountNode ? [[conn.accountNode, conn] as const] : []))
  const devices = new Map<string, Device>()
  for (const conn of connections) {
    const nodeId = conn.accountNode ?? (conn.linkedNode && nodes.has(conn.linkedNode) ? conn.linkedNode : undefined)
    const key = nodeId ?? conn.id
    const device = devices.get(key) ?? { id: key, name: '', routes: [], ...(nodeId ? { node: nodes.get(nodeId)! } : {}) }
    device.routes.push(conn)
    devices.set(key, device)
  }
  return [...devices.values()].map((device) => {
    const routes = [...device.routes.filter((conn) => !conn.accountNode), ...(device.node ? [device.node] : [])]
    // 配对连接的名称可由用户在手机上单独改，没改过时与账户名称一致。
    return { ...device, routes, name: connectionName(routes[0]!.name) }
  })
}

const orderKey = 'qn.mobile.deviceOrder'

function readOrder(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(orderKey) ?? '[]')
    if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) return ids
  } catch { /* 存储不可用时沿用连接顺序。 */ }
  return []
}

const useDeviceOrder = create<string[]>(readOrder)

export function saveDeviceOrder(ids: string[]) {
  useDeviceOrder.setState(ids, true)
  try { localStorage.setItem(orderKey, JSON.stringify(ids)) } catch { /* 当前会话仍可排序。 */ }
}

export function useDevices(): Device[] {
  const connections = useApp((s) => s.connections)
  const order = useDeviceOrder()
  const devices = useMemo(() => {
    const ranks = new Map(order.map((id, i) => [id, i]))
    const rank = (device: Device) => ranks.get(device.id) ?? order.length
    return groupDevices(connections).sort((a, b) => rank(a) - rank(b))
  }, [connections, order])
  useEffect(() => {
    // 用户排过序后，记住新设备的加入顺序。连接刷新期间暂缺的设备保留原位。
    if (!order.length || order !== useDeviceOrder.getState()) return
    const added = devices.map((device) => device.id).filter((id) => !order.includes(id))
    if (added.length) saveDeviceOrder([...order, ...added])
  }, [devices, order])
  return devices
}

type RouteState = Pick<AppState, 'activeId' | 'eventsConnected' | 'connectionStatus' | 'needsRepair' | 'connectionVersionErrors'>

/** 该用哪条连接：优先配对，已知不可用时换下一条，都不可用时仍取第一条。 */
export function pickRoute(state: RouteState, device: Device): Connection {
  const usable = (conn: Connection) => !state.needsRepair[conn.id] && !state.connectionVersionErrors[conn.id] &&
    (state.activeId === conn.id && state.eventsConnected ||
      state.connectionStatus[conn.id] !== 'offline' && state.connectionStatus[conn.id] !== 'mismatch')
  return device.routes.find(usable) ?? device.routes[0]!
}

/** With several computers, "this computer" is ambiguous, so local projects show their computer's name. */
export function useManyDevices(): boolean {
  const connections = useApp((s) => s.connections)
  const several = useHubComputers((s) => s.several !== false)
  return useMemo(() => several && connections.some((conn) => conn.hubDeviceId) || groupDevices(connections).length > 1, [connections, several])
}

/** The host a chat runs on, named only when there is more than one computer to confuse it with. */
export function useHostLabel(targetId: string | null): string | undefined {
  const many = useManyDevices()
  const targets = useDisplayTargets('available')
  return many ? targets.find((target) => target.id === targetId)?.name : undefined
}

/** 节点启动后可能已在账户中改名。只替换该连接自己的本机名，保留其下各远端的独立名称。 */
export function useDisplayTargets(source: 'live' | 'cached' | 'available' = 'live'): Target[] {
  const targets = useApp((s) => source === 'cached' || (source === 'available' && !s.targets.length)
    ? s.cachedQuotaTargets : s.targets)
  const conn = useApp((s) => s.connections.find((item) => item.id === s.activeId))
  return useMemo(() => {
    const name = conn?.name.trim()
    if (!name || !conn) return targets
    const local = targets.find((target) => target.kind === 'local')
    if (!local || local.name === name) return targets
    // 普通配对连接可能只保存了旧机器名，优先采用电脑刚返回的设备名。
    if (!conn.accountNode && !conn.linkedNode && name === conn.desktopName && local.name !== t('本机')) return targets
    return targets.map((target) => target === local ? { ...target, name: connectionName(name) } : target)
  }, [targets, conn])
}
