import { getLocale, hubAccountLabel, hubServer, hubSignIn, rememberHub, resolveHubLogin, t } from '@qn/codex-client'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useAccount } from '../accountState'
import { callDevice } from '../client'
import { groupHubDevices, type HubDevice, type HubRoute, type HubRow } from '../hubDevices'
import { formatConnectionAddress, parsePairingLink } from '../link'
import { friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import { formatBytes } from '../viewer'
import { AccountRequest } from './AccountRequest'
import { Badge, Button, Dialog, Field, Loading, Note } from './ui'

type HubStatus = { member?: string; endpoint?: string; hubFingerprint?: string }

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
  const [password, setPassword] = useState('')
  const [fingerprint, setFingerprint] = useState('')
  const { code: loginCode, legacy, needsServer, invalidRoute, offerPin } = hubSignIn(code, password)
  const [error, setError] = useState<string | null>(null)
  const [refreshId, setRefreshId] = useState(0)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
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
        rememberHub(next)
        setStatus(next)
        const result = next.endpoint ? await callDevice<{ devices: HubDevice[]; member?: string }>('hub.devices', {}) : null
        if (disposed) return
        if (result?.member !== undefined) setStatus({ ...next, member: result.member })
        setDevices(result?.devices ?? null)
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
    setConfirmRevoke(null)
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
    if (!loginCode) return
    // 配对信息贴到登录框时直接转去配对，无需用户重新粘贴。
    if (parsePairingLink(code)) {
      onClose()
      openAddForm()
      useApp.getState().setFormPaste(code)
      if (useApp.getState().parsePaste()) void useApp.getState().connectImported()
      return
    }
    void perform(async () => {
      const resolved = await resolveHubLogin(loginCode, fingerprint,
        address => callDevice<{ fingerprint: string }>('hub.certificate', address), hubServer())
      const next = await callDevice<HubStatus>('hub.login', { code: resolved })
      rememberHub(next)
      setStatus(next)
      setFingerprint('')
      setCode('')
      setPassword('')
      setSignedInNow(true)
      refresh()
    }, t('登录失败'))
  }

  function logout() {
    void perform(async () => {
      setStatus(await callDevice<HubStatus>('hub.logout', {}))
      setExpanded(null)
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

  const rows = groupHubDevices(devices ?? [], connections, gatewayConnected ? activeId : null)
  const user = rows[0]?.primary.device.user
  const sharedUser = status?.member ?? (user && rows.every(({ primary }) => primary.device.user === user) ? user : undefined)
  const online = rows.filter(({ primary }) => primary.active || primary.device.online).length
  const label = hubAccountLabel(status?.endpoint, sharedUser)
  const summary = [label === status?.endpoint && sharedUser && `@${sharedUser}`, rows.length > 0 && t('共 {count} 台设备', { count: rows.length }),
    online > 0 && t('{count} 台在线', { count: online })].filter(Boolean).join(' · ')

  function renderRoute({ device, connection, active, viaHub }: HubRoute, name: string, row?: HubRow) {
    const detail = !row
    const group = row && row.routes.length > 1 ? row : undefined
    const open = expanded === group?.key
    const bytes = row?.bytes ?? device.bytes
    const reachable = active || device.online
    const address = formatConnectionAddress(device.host, device.port)
    return (
      <>
        <div className="qn-hub-row">
          <div className="min-w-0 flex-1">
            {detail ? <p className="text-sm">{name}</p> : <h3 className="qn-list-primary qn-clamp-2">{name}</h3>}
            <p className="qn-connection-status text-[11px] text-qn-muted">
              <Badge tone={reachable ? 'ok' : 'muted'}>{active ? t('已连接') : device.online ? t('在线') : t('离线')}</Badge>
              {!detail && !sharedUser && device.user && <span>@{device.user}</span>}
              {!reachable && device.lastSeenAt > 0
                ? <span>{t('最近在线 {time}', {
                  time: lastSeenLabel(device.lastSeenAt),
                })}</span>
                : null}
              {bytes > 0 && <span>{t('已传输 {size}', { size: formatBytes(bytes) })}</span>}
            </p>
            {/* 纯 IP 模式下电脑与 Hub 同址，上方已显示过，不再重复。 */}
            {address !== status?.endpoint && <p className="qn-mono break-all text-[11px] text-qn-muted">{address}</p>}
            {active && !viaHub && <p className="text-xs text-qn-muted">{t('当前使用 {address}，未经过 Hub。', {
              address: formatConnectionAddress(active.host, active.port),
            })}</p>}
          </div>
          {(!group || !open) && (!connection || viaHub || device.online) && <Button className="qn-pill-action" data-accent={connection && !active ? true : undefined} disabled={pending}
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
          {group ? (
            <Button variant="ghost" className="qn-pill-action" disabled={pending} aria-expanded={open} onClick={() => {
              setConfirmRevoke(null)
              setExpanded(open ? null : group.key)
            }}>{t('{count} 条共享', { count: group.routes.length })}</Button>
          ) : <Button variant="ghost" className="qn-pill-action qn-hub-revoke" disabled={pending} aria-expanded={confirmRevoke === device.id}
            aria-label={t('撤销 {name} 的 Hub 共享', { name })} onClick={() => setConfirmRevoke(confirmRevoke === device.id ? null : device.id)}>
            {t('撤销共享')}
          </Button>}
        </div>
        {!group && confirmRevoke === device.id && (
          <div className="space-y-2 px-3 pb-3">
            <p className="text-sm text-qn-muted">{detail ? t('只撤销这条共享，使用它的连接会断开。') : t('撤销后会断开通过 Hub 访问这台电脑的连接。')}</p>
            <div className="flex gap-2">
              <Button className="flex-1" disabled={pending} onClick={() => setConfirmRevoke(null)}>{t('取消')}</Button>
              <Button className="flex-1" variant="danger" disabled={pending} onClick={() => revoke(device.id)}>{t('确认撤销')}</Button>
            </div>
          </div>
        )}
      </>
    )
  }

  return (
    <Dialog title={t('管理 Hub 设备')} onClose={onClose}>
      <div className="space-y-3" aria-busy={pending}>
        {error && <div role="alert"><Note message={error} tone="error" onClose={() => setError(null)} /></div>}
        {loading && !status && <Loading text={t('正在读取 Hub 状态…')} />}
        {!loading && !status && <Button onClick={refresh}>{t('刷新')}</Button>}
        {status && !status.endpoint && (
          <form onSubmit={(event) => { event.preventDefault(); login() }}>
            <p className="mb-3 text-sm text-qn-muted">{t('登录后可申请加入你的账户，直接使用所有设备，也可以查看和撤销电脑的 Hub 共享。电脑就在手边时，扫配对二维码也能加入，不用登录。')}</p>
            <Field label={t('Hub 账号')} hint={t('使用与网页版相同的账号和密码。也可在账号栏粘贴旧登录码。')}>
              <input className="qn-input" type={legacy ? 'password' : 'text'} autoComplete={legacy ? 'off' : 'username'} autoCapitalize="off" autoCorrect="off"
                spellCheck={false} placeholder={t('用户名或短账号')} maxLength={2048} value={code} disabled={pending}
                onChange={(event) => { setCode(event.target.value); setPassword(''); setFingerprint('') }} />
            </Field>
            {invalidRoute && <Note message={t('Hub 短账号校验失败，请检查账号。')} />}
            {needsServer && <Note message={t('请使用管理员提供的短账号或旧登录码。')} />}
            {!legacy && <Field label={t('Hub 密码')}>
              <input className="qn-input" type="password" autoComplete="current-password" value={password}
                disabled={pending} onChange={(event) => setPassword(event.target.value)} />
            </Field>}
            {offerPin && <details className="my-3">
              <summary className="flex cursor-default list-none items-center gap-1 text-sm text-qn-muted [&::-webkit-details-marker]:hidden">
                <ChevronDown size={16} aria-hidden />{t('自签名证书 · 首次连接')}
              </summary>
              <Field label={t('管理员提供的 SHA-256 证书指纹')}>
                <input className="qn-input" autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false}
                  maxLength={128} value={fingerprint} disabled={pending} onChange={event => setFingerprint(event.target.value)} />
              </Field>
            </details>}
            <Button type="submit" variant="primary" className="qn-button-cta w-full" disabled={pending || !loginCode}>
              {busy ? t('正在登录…') : t('登录')}
            </Button>
          </form>
        )}
        {status?.endpoint && (
          <>
            <div className="flex items-center gap-1">
              <div className="min-w-0 flex-1">
                <p className="qn-mono break-all text-sm">{label}</p>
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
                {rows.map((row) => {
                  const { key, name, primary, routes } = row
                  return (
                    <li key={key}>
                      {renderRoute(primary, name, row)}
                      {routes.length > 1 && expanded === key && <div className="pl-3">
                        {routes.map((route) => {
                          const kind = route.connection?.accountNode ? t('账户连接') : route.connection ? t('配对连接') : t('未配对')
                          return <div key={route.device.id}>{renderRoute(route, kind + ' · ' + route.device.id.slice(0, 8))}</div>
                        })}
                      </div>}
                    </li>
                  )
                })}
              </ul>}
              {rows.some(({ primary }) => !primary.connection) && <p className="px-1 text-xs text-qn-muted">{t('配对前，先在那台电脑的「设置 → 远程访问 → 我的设备」点「添加手机」，再用手机扫码。')}</p>}
              {rows.some(({ primary }) => primary.connection && !primary.active && !primary.device.online) && <p className="px-1 text-xs text-qn-muted">{t('离线的电脑重新连上 Hub 后，刷新即可连接。')}</p>}
            </section>
          </>
        )}
      </div>
    </Dialog>
  )
}
