import { getLocale, t } from '@qn/codex-client'
import { RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useAccount } from '../accountState'
import { callDevice } from '../client'
import { formatConnectionAddress, normalizeFingerprint, parsePairingLink } from '../link'
import { connectionName } from '../names'
import { friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import type { Connection } from '../types'
import { formatBytes } from '../viewer'
import { AccountRequest } from './AccountRequest'
import { Badge, Button, Dialog, Field, Loading, Note } from './ui'

type HubStatus = { endpoint?: string }
type HubDevice = {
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

function pairedConnection(device: HubDevice, connections: Connection[]): Connection | undefined {
  const fingerprint = normalizeFingerprint(device.fingerprint)
  if (!fingerprint) return undefined
  const matches = connections.filter((connection) => normalizeFingerprint(connection.fp) === fingerprint)
  return matches.find(({ host, port }) => host === device.host && port === device.port) ?? matches[0]
}

type HubRow = { device: HubDevice; connection?: Connection; active?: Connection; viaHub: boolean; reachable: boolean }

/** 能用的排前面：正在使用、在线、离线，离线的按最近在线排序。 */
function sortRows(rows: HubRow[]): HubRow[] {
  const rank = (row: HubRow) => row.active ? 0 : row.reachable ? 1 : 2
  return [...rows].sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? b.device.lastSeenAt - a.device.lastSeenAt : 0))
}

/** 今年内省去年份，窄屏上状态和传输量仍能排在一行。 */
function lastSeenLabel(at: number): string {
  const date = new Date(at)
  return date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

export function HubConnections({ onClose }: { onClose: () => void }) {
  const connections = useApp((s) => s.connections)
  const activeId = useApp((s) => s.activeId)
  const gatewayConnected = useApp(gatewayAvailable)
  const routeViaHub = useApp((s) => s.routeViaHub)
  const openAddForm = useApp((s) => s.openAddForm)
  const [status, setStatus] = useState<HubStatus | null>(null)
  const [devices, setDevices] = useState<HubDevice[] | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [refreshId, setRefreshId] = useState(0)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null)
  const joined = useAccount((s) => s.accountId !== null && !s.removed)
  /** 刚输入过登录码，直接申请加入账户 */
  const [signedInNow, setSignedInNow] = useState(false)

  useEffect(() => {
    let disposed = false
    async function load() {
      try {
        const next = await callDevice<HubStatus>('hub.status', {})
        if (disposed) return
        setStatus(next)
        const list = next.endpoint ? (await callDevice<{ devices: HubDevice[] }>('hub.devices', {})).devices : null
        if (!disposed) setDevices(list)
      } catch (err) {
        if (!disposed) setError(friendlyError(err, t('读取 Hub 设备失败。')))
      } finally {
        if (!disposed) setLoading(false)
      }
    }
    void load()
    return () => { disposed = true }
  }, [refreshId])

  const pending = loading || busy

  function refresh() {
    setError(null)
    setLoading(true)
    setRefreshId((id) => id + 1)
  }

  async function perform(action: () => Promise<void>, fallback: string) {
    if (pending) return
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(friendlyError(err, fallback))
    } finally {
      setBusy(false)
    }
  }

  function login() {
    if (!code.trim()) return
    // 配对信息贴到登录框时直接转去配对，无需用户重新粘贴。
    if (parsePairingLink(code)) {
      onClose()
      openAddForm()
      useApp.getState().setFormPaste(code)
      if (useApp.getState().parsePaste()) void useApp.getState().connectImported()
      return
    }
    void perform(async () => {
      setStatus(await callDevice<HubStatus>('hub.login', { code: code.trim() }))
      setCode('')
      setSignedInNow(true)
      refresh()
    }, t('登录失败'))
  }

  function logout() {
    void perform(async () => {
      setStatus(await callDevice<HubStatus>('hub.logout', {}))
      setDevices(null)
      setConfirmRevoke(null)
    }, t('退出登录失败'))
  }

  function revoke(id: string) {
    void perform(async () => {
      await callDevice('hub.revoke', { id })
      setDevices((list) => list?.filter((item) => item.id !== id) ?? null)
      setConfirmRevoke(null)
    }, t('撤销 Hub 共享失败。'))
  }

  const rows = sortRows((devices ?? []).map((device) => {
    const active = gatewayConnected ? pairedConnection(device, connections.filter(({ id }) => id === activeId)) : undefined
    return {
      device, active, connection: pairedConnection(device, connections),
      viaHub: active?.host === device.host && active.port === device.port,
      // 配对事件流已建立时以它为准，Hub 列表里的在线状态可能还没刷新。
      reachable: Boolean(active) || device.online,
    }
  }))
  // 通常都属于同一个 Hub 用户，只在顶部显示一次。
  const sharedUser = rows[0]?.device.user && rows.every(({ device }) => device.user === rows[0]!.device.user) ? rows[0].device.user : undefined
  const online = rows.filter((row) => row.reachable).length
  const summary = [sharedUser && `@${sharedUser}`, rows.length > 0 && t('共 {count} 台设备', { count: rows.length }),
    online > 0 && t('{count} 台在线', { count: online })].filter(Boolean).join(' · ')

  return (
    <Dialog title={t('管理 Hub 设备')} onClose={onClose}>
      <div className="space-y-3" aria-busy={pending}>
        {error && <div role="alert"><Note message={error} tone="error" onClose={() => setError(null)} /></div>}
        {loading && !status && <Loading text={t('正在读取 Hub 状态…')} />}
        {!loading && !status && <Button onClick={refresh}>{t('刷新')}</Button>}
        {status && !status.endpoint && (
          <form onSubmit={(event) => { event.preventDefault(); login() }}>
            <p className="mb-3 text-sm text-qn-muted">{t('登录后可申请加入你的账户，直接使用所有设备，也可以查看和撤销电脑的 Hub 共享。电脑就在手边时，扫配对二维码也能加入，不用登录。')}</p>
            <Field label={t('Hub 登录码')} hint={t('与电脑登录 Hub 时使用的是同一个登录码。')}>
              <input className="qn-input qn-mono" type="password" autoComplete="off" autoCapitalize="off" autoCorrect="off"
                spellCheck={false} placeholder="qnhub://login?…" maxLength={2048} value={code} disabled={pending}
                onChange={(event) => setCode(event.target.value)} />
            </Field>
            <Button type="submit" variant="primary" className="qn-button-cta w-full" disabled={pending || !code.trim()}>
              {busy ? t('正在登录…') : t('登录')}
            </Button>
          </form>
        )}
        {status?.endpoint && (
          <>
            <div className="flex items-center gap-1">
              <div className="min-w-0 flex-1">
                <p className="qn-mono break-all text-sm">{status.endpoint}</p>
                <p className="text-xs text-qn-muted">{summary || t('已登录')}</p>
              </div>
              <Button variant="ghost" className="qn-header-icon qn-hub-icon" aria-label={t('刷新 Hub 设备')} disabled={pending} onClick={refresh}>
                <RefreshCw size={18} className={loading ? 'qn-spin' : undefined} aria-hidden />
              </Button>
              <Button variant="ghost" className="qn-hub-logout" disabled={pending} onClick={logout}>{t('退出登录')}</Button>
            </div>
            {!joined && <AccountRequest auto={signedInNow} onJoined={onClose} />}
            <section className="space-y-2" aria-label={t('Hub 设备')}>
              {loading && !devices && <Loading text={t('正在读取 Hub 设备…')} />}
              {devices?.length === 0 && <p className="text-sm text-qn-muted">{t('此 Hub 账号还没有注册电脑。')}</p>}
              {rows.length > 0 && <ul className="qn-hub-list">
                {rows.map(({ device, connection, active, viaHub, reachable }) => {
                  const name = connectionName(connection?.name.trim() || device.name)
                  const address = formatConnectionAddress(device.host, device.port)
                  // 同一台电脑可能既单独配对、又以账户节点注册，名称相同时标出来。
                  const twin = connection && !connection.accountNode &&
                    rows.some((row) => row.connection?.accountNode && connectionName(row.connection.name.trim() || row.device.name) === name)
                  return (
                    <li key={device.id}>
                      <div className="qn-hub-row">
                        <div className="min-w-0 flex-1">
                          <h3 className="qn-list-primary qn-clamp-2">{twin ? t('{name}（配对）', { name }) : name}</h3>
                          <p className="qn-connection-status text-[11px] text-qn-muted">
                            <Badge tone={reachable ? 'ok' : 'muted'}>{active ? t('已连接') : device.online ? t('在线') : t('离线')}</Badge>
                            {!sharedUser && device.user && <span>@{device.user}</span>}
                            {!reachable && device.lastSeenAt > 0
                              ? <span>{t('最近在线 {time}', {
                                time: lastSeenLabel(device.lastSeenAt),
                              })}</span>
                              : null}
                            {device.bytes > 0 && <span>{t('已传输 {size}', { size: formatBytes(device.bytes) })}</span>}
                          </p>
                          {/* 纯 IP 模式下电脑与 Hub 同址，上方已显示过，不再重复。 */}
                          {address !== status.endpoint && <p className="qn-mono break-all text-[11px] text-qn-muted">{address}</p>}
                          {active && !viaHub && <p className="text-xs text-qn-muted">{t('当前使用 {address}，未经过 Hub。', {
                            address: formatConnectionAddress(active.host, active.port),
                          })}</p>}
                        </div>
                        {(!connection || viaHub || device.online) && <Button className="qn-pill-action" data-accent={connection && !active ? true : undefined} disabled={pending}
                          aria-label={!connection ? t('配对 {name}', { name }) : active ? undefined : t('连接 {name}', { name })} onClick={() => {
                          if (!connection) {
                            onClose()
                            openAddForm()
                            return
                          }
                          // 局域网配对的连接也可改走 Hub：令牌两条通道通用，原私网地址保留为候选线路。
                          void perform(async () => {
                            await routeViaHub(connection.id, device.host, device.port)
                            onClose()
                          }, t('保存连接失败'))
                        }}>{!connection ? t('配对') : viaHub ? t('查看主机') : active ? t('改用 Hub') : t('连接')}</Button>}
                        <Button variant="ghost" className="qn-pill-action qn-hub-revoke" disabled={pending} aria-expanded={confirmRevoke === device.id}
                          aria-label={t('撤销 {name} 的 Hub 共享', { name })} onClick={() => setConfirmRevoke(confirmRevoke === device.id ? null : device.id)}>
                          {t('撤销共享')}
                        </Button>
                      </div>
                      {confirmRevoke === device.id && (
                        <div className="space-y-2 px-3 pb-3">
                          <p className="text-sm text-qn-muted">{t('撤销后会断开通过 Hub 访问这台电脑的连接。')}</p>
                          <div className="flex gap-2">
                            <Button className="flex-1" disabled={pending} onClick={() => setConfirmRevoke(null)}>{t('取消')}</Button>
                            <Button className="flex-1" variant="danger" disabled={pending} onClick={() => revoke(device.id)}>{t('确认撤销')}</Button>
                          </div>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>}
              {rows.some((row) => !row.connection) && <p className="px-1 text-xs text-qn-muted">{t('配对前，先在那台电脑的「设置 → 远程访问 → 我的设备」点「添加手机」，再用手机扫码。')}</p>}
              {rows.some((row) => row.connection && !row.reachable) && <p className="px-1 text-xs text-qn-muted">{t('离线的电脑重新连上 Hub 后，刷新即可连接。')}</p>}
            </section>
          </>
        )}
      </div>
    </Dialog>
  )
}
