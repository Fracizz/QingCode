import { getLocale, t } from '@qn/codex-client'
import { RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { callDevice } from '../client'
import { formatConnectionAddress, normalizeFingerprint, parsePairingLink } from '../link'
import { connectionName } from '../names'
import { friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import type { Connection } from '../types'
import { formatBytes } from '../viewer'
import { Badge, Button, Card, Dialog, Field, Loading, Note } from './ui'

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

  return (
    <Dialog title={t('管理 Hub 设备')} onClose={onClose}>
      <div className="space-y-3" aria-busy={pending}>
        {error && <div role="alert"><Note message={error} tone="error" onClose={() => setError(null)} /></div>}
        {loading && !status && <Loading text={t('正在读取 Hub 状态…')} />}
        {!loading && !status && <Button onClick={refresh}>{t('刷新')}</Button>}
        {status && !status.endpoint && (
          <form onSubmit={(event) => { event.preventDefault(); login() }}>
            <p className="mb-3 text-sm text-qn-muted">{t('登录后可查看电脑是否在线、撤销共享，或让已配对的电脑改走 Hub。只想连接电脑时无需登录，直接扫电脑上的配对二维码即可。')}</p>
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
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-xs text-qn-muted">{t('已登录')}</p>
                <p className="qn-mono break-all text-sm">{status.endpoint}</p>
              </div>
              <Button variant="ghost" className="shrink-0 text-qn-muted" disabled={pending} onClick={logout}>{t('退出登录')}</Button>
            </div>
            <section aria-label={t('Hub 设备')}>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="qn-label">{t('Hub 设备')}</h3>
                <Button variant="ghost" className="qn-header-icon" aria-label={t('刷新 Hub 设备')} disabled={pending} onClick={refresh}>
                  <RefreshCw size={18} className={loading ? 'qn-spin' : undefined} aria-hidden />
                </Button>
              </div>
              {loading && !devices && <Loading text={t('正在读取 Hub 设备…')} />}
              {devices?.length === 0 && <p className="text-sm text-qn-muted">{t('此 Hub 账号还没有注册电脑。')}</p>}
              {!!devices?.length && <ul className="space-y-2">
                {devices.map((device) => {
                  const name = connectionName(device.name)
                  const connection = pairedConnection(device, connections)
                  const active = gatewayConnected ? pairedConnection(device, connections.filter(({ id }) => id === activeId)) : undefined
                  const viaHub = active?.host === device.host && active.port === device.port
                  // 配对事件流已建立时以它为准，Hub 列表里的在线状态可能还没刷新。
                  const reachable = Boolean(active) || device.online
                  const address = formatConnectionAddress(device.host, device.port)
                  const details = [device.user && `@${device.user}`, t('已传输 {size}', { size: formatBytes(device.bytes) })]
                    .filter(Boolean).join(' · ')
                  return (
                    <li key={device.id}>
                      <Card>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 break-words">
                            <h4 className="font-medium">{name}</h4>
                            {/* 纯 IP 模式下电脑与 Hub 同址，上方已显示过，不再重复。 */}
                            {address !== status.endpoint && <p className="qn-mono break-all text-xs text-qn-muted">{address}</p>}
                            <p className="mt-1 text-xs text-qn-muted">{details}</p>
                            {!reachable && device.lastSeenAt > 0 && <p className="text-xs text-qn-muted">{t('最近在线 {time}', {
                              time: new Date(device.lastSeenAt).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN'),
                            })}</p>}
                          </div>
                          <Badge tone={reachable ? 'ok' : 'muted'}>{active ? t('已连接') : device.online ? t('在线') : t('离线')}</Badge>
                        </div>
                        {!connection && <p className="mt-3 text-sm text-qn-muted">{t('请在这台电脑的 Hub 设置生成一次性配对二维码，然后扫码导入。')}</p>}
                        {active && !viaHub && <p className="mt-3 text-sm text-qn-muted">{t('当前使用 {address}，未经过 Hub。', {
                          address: formatConnectionAddress(active.host, active.port),
                        })}</p>}
                        {connection && !reachable && <p className="mt-3 text-sm text-qn-muted">{t('电脑未连接到 Hub，上线后刷新即可连接。')}</p>}
                        {confirmRevoke === device.id ? (
                          <div className="mt-3 space-y-2">
                            <p className="text-sm text-qn-muted">{t('撤销后会断开通过 Hub 访问这台电脑的连接。')}</p>
                            <div className="flex flex-wrap gap-2">
                              <Button disabled={pending} onClick={() => setConfirmRevoke(null)}>{t('取消')}</Button>
                              <Button variant="danger" disabled={pending} onClick={() => revoke(device.id)}>{t('确认撤销')}</Button>
                            </div>
                          </div>
                        ) : (
                          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                            {(!connection || viaHub || device.online) && <Button variant={connection && !active ? 'primary' : 'default'} disabled={pending}
                              aria-label={connection && !active ? t('连接 {name}', { name }) : undefined} onClick={() => {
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
                            }}>{!connection ? t('扫码或手动添加') : viaHub ? t('查看主机') : active ? t('改用 Hub 连接') : t('连接')}</Button>}
                            <Button variant="ghost" className="ms-auto text-qn-danger" disabled={pending}
                              aria-label={t('撤销 {name} 的 Hub 共享', { name })} onClick={() => setConfirmRevoke(device.id)}>{t('撤销')}</Button>
                          </div>
                        )}
                      </Card>
                    </li>
                  )
                })}
              </ul>}
            </section>
          </>
        )}
      </div>
    </Dialog>
  )
}
