import { t } from '@qn/codex-client'
import { hubChooser, hubView, loadHubMenu, openHubDevice, signOutHub, type HubMenuData } from '@qn/codex-client/browser/hubPortal'
import { Check, ChevronRight, ChevronsUpDown, KeyRound, LogOut, Monitor, Shield } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { browserBuild } from '../browserGateway'
import { keepHubTab, rememberHubComputers, useHubComputers } from '../hubComputers'
import { friendlyError } from '../state'
import { useApp } from '../store'
import { gatewayAvailable } from '../targetConnection'
import { toast } from '../toast'
import type { Connection } from '../types'
import { useWorkspace } from '../workspace'
import { Latency } from './AccountMachines'
import { Badge, Button, Dialog, Loading, Note, StatusDot } from './ui'

/** The computers of the signed-in Hub account. Loads only when opened through a shared Hub. */
export function useHubMenu(enabled = true) {
  const [data, setData] = useState<HubMenuData>()
  const [error, setError] = useState(false)
  const request = useRef<AbortController | null>(null)
  const reload = useCallback(async () => {
    request.current?.abort()
    const controller = request.current = new AbortController()
    try {
      const next = await loadHubMenu(controller.signal)
      if (controller.signal.aborted) return
      setData(next)
      rememberHubComputers(next.devices)
      setError(false)
    } catch {
      if (!controller.signal.aborted) setError(true)
    }
  }, [])
  useEffect(() => {
    if (!enabled) return
    void reload()
    return () => request.current?.abort()
  }, [enabled, reload])
  return { data, error, reload }
}

/** Connection state of the open computer. The Hub only knows whether the others are online. */
function useCurrentState() {
  const connected = useApp(gatewayAvailable)
  const failed = useApp((s) => s.eventsError !== null)
  return connected ? { tone: 'ok', label: t('已连接') } as const
    : failed ? { tone: 'muted', label: t('未连接') } as const
      : { tone: 'warn', label: t('连接中…') } as const
}

/** Names the open computer above the workspace lists and in the chat sidebar. Tap to switch. Hidden when the account has no other. */
export function HubPortalMenu() {
  const current = useApp(s => s.connections.find(c => c.id === s.activeId))
  const id = browserBuild && current?.hubDeviceId
  const name = current?.desktopName
  const { tone, label } = useCurrentState()
  const [open, setOpen] = useState(false)
  const { several, checked } = useHubComputers()
  // A new computer also shows up here after the connections page or the sheet has listed it.
  const { error } = useHubMenu(!!id && !checked)
  // If the Hub cannot say, keep the switcher, because its sheet leads back to the Hub.
  if (!id || !name || !(several ?? error)) return null
  return (
    <div className="qn-machine-switcher">
      <button type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={t('切换电脑 · {name}', { name })}
        className="qn-machine-current" data-tone={tone} onClick={() => setOpen(true)}>
        <StatusDot tone={tone} />
        <span className="min-w-0 truncate">{name}</span>
        <small>{label}</small>
        <ChevronsUpDown size={16} aria-hidden className="ml-auto shrink-0 text-qn-muted" />
      </button>
      {open && <HubSheet id={id} close={() => setOpen(false)} />}
    </div>
  )
}

function HubSheet({ id, close }: { id: string; close: () => void }) {
  const { data, error } = useHubMenu()
  const current = useCurrentState()
  const switchTo = (device: string) => {
    if (useApp.getState().page === 'workspace') keepHubTab(useWorkspace.getState().tab)
    openHubDevice(device)
  }
  return (
    <Dialog title={t('切换电脑')} onClose={close} subtitle={data && accountLabel(data)}>
      {error ? <>
        <Note tone="error" message={t('连接 Hub 失败，请稍后重试。')} />
        <Button className="w-full" onClick={() => location.assign(hubChooser)}>{t('返回 Hub 选择电脑')}</Button>
      </>
        : !data ? <Loading text={t('正在连接…')} /> : (
          <div className="qn-project-host-list" role="group" aria-label={t('切换电脑')}>
            {data.devices.map(device => {
              const selected = device.id === id
              const { tone, label } = selected ? current : deviceState(device.online)
              return (
                <button type="button" key={device.id} className="qn-row qn-project-filter-option disabled:opacity-45" aria-pressed={selected}
                  disabled={!selected && !device.online} onClick={() => selected ? close() : switchTo(device.id)}>
                  <span className="qn-project-host-icon"><Monitor size={16} strokeWidth={1.75} aria-hidden /></span>
                  <span className="min-w-0 flex-1 break-words">{device.name}</span>
                  <Badge tone={tone}>{label}</Badge>
                  <Check size={18} className={`shrink-0 text-qn-accent${selected ? '' : ' invisible'}`} aria-hidden />
                </button>
              )
            })}
          </div>
        )}
    </Dialog>
  )
}

const deviceState = (online: boolean) => online
  ? { tone: 'ok', label: t('在线') } as const : { tone: 'muted', label: t('离线') } as const

export const accountLabel = (data: HubMenuData) => data.account ? data.account + data.suffix : t('管理员')

/** The connection page of a Hub session: every computer on the account, then layout and account actions. */
export function HubAccount({ conn, hub: { data, error, reload } }: { conn: Connection; hub: ReturnType<typeof useHubMenu> }) {
  const current = useCurrentState()
  const latency = useApp((s) => s.connectionLatencyMs[conn.id])
  const activate = useApp((s) => s.activate)
  const [confirming, setConfirming] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const id = conn.hubDeviceId!
  const mode = hubView()
  // The open computer stays reachable while the list loads or the Hub is unavailable.
  const devices = data?.devices ?? [{ id, name: conn.desktopName, online: true }]
  async function signOut() {
    setSigningOut(true)
    try {
      await signOutHub()
    } catch (err) {
      setSigningOut(false)
      toast(friendlyError(err, t('退出登录失败')), { tone: 'error' })
    }
  }
  return <>
    <h2 className="qn-machines-title flex items-center justify-between">
      {t('我的电脑')}
      {data && <span className="font-normal tabular-nums">{t('{online}/{total} 在线', { online: devices.filter((device) => device.online).length, total: devices.length })}</span>}
    </h2>
    <div className="qn-connection-list">
      {devices.map((device) => {
        const selected = device.id === id
        const { tone, label } = selected ? current : deviceState(device.online)
        return (
          <div key={device.id} className="qn-connection-card pr-3" data-current={selected || undefined}>
            <button type="button" className="qn-row-trigger" aria-current={selected || undefined} disabled={!selected && !device.online}
              onClick={() => selected ? void activate(conn.id, 'targets') : openHubDevice(device.id)}>
              <span className="qn-connection-icon" aria-hidden><Monitor size={20} strokeWidth={1.75} /></span>
              <span className="qn-row-copy qn-connection-details">
                <span className="qn-list-primary qn-clamp-2">{device.name}</span>
                <span className="qn-connection-status">
                  <Badge tone={tone}>{label}</Badge>
                  {selected && current.tone === 'ok' && latency != null && <Latency ms={latency} />}
                </span>
              </span>
            </button>
            <StatusDot tone={tone} />
          </div>
        )
      })}
    </div>
    {error && <Note tone="error" message={t('连接 Hub 失败，请稍后重试。')} actionLabel={t('重试')} onAction={() => void reload()} />}
    <div className="qn-list-group qn-connection-actions">
      <div className="qn-hub-layout">
        <div className="min-w-0">
          <h2 className="qn-list-primary">{t('界面模式')}</h2>
          <p className="qn-subtitle whitespace-normal">{t('自动：触屏设备和窄窗口用手机版')}</p>
        </div>
        <div className="qn-segment" role="group" aria-label={t('界面模式')}>
          <button type="button" aria-pressed={mode === 'auto'} onClick={() => openHubDevice(id, 'auto')}>{t('自动')}</button>
          <button type="button" aria-pressed={mode === 'mobile'} onClick={() => openHubDevice(id, 'mobile')}>{t('手机版')}</button>
          <button type="button" aria-pressed={mode === 'desktop'} onClick={() => openHubDevice(id, 'desktop')}>{t('电脑版')}</button>
        </div>
      </div>
      {data && <button type="button" className="qn-row-trigger" onClick={() => location.assign(data.account ? hubChooser + '?change=1' : '/admin/')}>
        <span className="qn-connection-icon" aria-hidden>{data.account ? <KeyRound size={20} strokeWidth={1.75} /> : <Shield size={20} strokeWidth={1.75} />}</span>
        <span className="qn-row-copy qn-list-primary">{data.account ? t('修改密码') : t('管理后台')}</span>
        <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
      </button>}
      <button type="button" className="qn-row-trigger" aria-haspopup="dialog" onClick={() => setConfirming(true)}>
        <span className="qn-connection-icon text-qn-danger" aria-hidden><LogOut size={20} strokeWidth={1.75} /></span>
        <span className="qn-row-copy qn-list-primary text-qn-danger">{t('退出登录')}</span>
      </button>
    </div>
    {confirming && (
      <Dialog title={t('退出登录')} onClose={() => { if (!signingOut) setConfirming(false) }}>
        <p className="mb-4 text-sm text-qn-muted">{t('此浏览器会退出整个 Hub 账号，需要重新登录才能访问其中的电脑。')}</p>
        <div className="flex gap-2">
          <Button className="flex-1" disabled={signingOut} onClick={() => setConfirming(false)}>{t('取消')}</Button>
          <Button className="flex-1" variant="danger" disabled={signingOut} onClick={() => void signOut()}>{t('退出登录')}</Button>
        </div>
      </Dialog>
    )}
  </>
}
