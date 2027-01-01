import { t } from '@qn/codex-client'
import { hubChooser, hubView, loadHubMenu, openHubDevice, signOutHub, type HubMenuData } from '@qn/codex-client/browser/hubPortal'
import { Check, ChevronsUpDown, KeyRound, LogOut, Monitor, Shield } from 'lucide-react'
import { useEffect, useState } from 'react'
import { browserBuild } from '../browserGateway'
import { useApp } from '../store'
import { Button, Dialog, Loading, Note, SheetAction } from './ui'

export function HubPortalMenu() {
  const current = useApp(s => s.connections.find(c => c.id === s.activeId))
  const id = browserBuild && current?.hubDeviceId
  const name = current?.desktopName
  const [open, setOpen] = useState(false)
  if (!id || !name) return null
  return <>
    <button type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={t('切换电脑 · {name}', { name })}
      className="qn-pressable flex min-h-11 w-full shrink-0 items-center gap-2 rounded-lg px-2 text-sm text-qn-text"
      onClick={() => setOpen(true)}>
      <Monitor size={18} aria-hidden className="shrink-0 text-qn-muted" />
      <span className="min-w-0 flex-1 truncate text-left">{name}</span>
      <ChevronsUpDown size={16} aria-hidden className="shrink-0 text-qn-muted" />
    </button>
    {open && <HubSheet id={id} close={() => setOpen(false)} />}
  </>
}

function HubSheet({ id, close }: { id: string; close: () => void }) {
  const [data, setData] = useState<HubMenuData>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    loadHubMenu(controller.signal).then(setData, () => {
      if (!controller.signal.aborted) setError(true)
    })
    return () => controller.abort()
  }, [])
  const mode = hubView()
  return (
    <Dialog title={t('切换电脑')} onClose={close} subtitle={data && (data.account ? data.account + data.suffix : t('管理员'))}>
      {error ? <>
        <Note tone="error" message={t('连接 Hub 失败，请稍后重试。')} />
        <Button className="w-full" onClick={() => location.assign(hubChooser)}>{t('返回 Hub 选择电脑')}</Button>
      </>
        : !data ? <Loading text={t('正在连接…')} /> : <>
          {data.devices.map(device => (
            <SheetAction icon={Monitor} key={device.id} disabled={!device.online} className="[&>.qn-sheet-action-label]:flex-1"
              onClick={() => device.id === id ? close() : openHubDevice(device.id)}>
              <span className="flex items-center justify-between gap-3">
                <span className="min-w-0">{device.name}</span>
                <span className="flex shrink-0 items-center gap-1.5 text-xs text-qn-muted">
                  {device.online ? t('在线') : t('离线')}
                  {device.id === id && <Check size={16} className="text-qn-accent" aria-hidden />}
                </span>
              </span>
            </SheetAction>
          ))}
          <h3 className="mb-2 mt-3 text-sm text-qn-muted">{t('界面模式')}</h3>
          <div className="qn-segment mb-3" role="group" aria-label={t('界面模式')}>
            <button type="button" aria-pressed={mode === 'auto'} onClick={() => openHubDevice(id, 'auto')}>{t('自动')}</button>
            <button type="button" aria-pressed={mode === 'desktop'} onClick={() => openHubDevice(id, 'desktop')}>{t('电脑版')}</button>
            <button type="button" aria-pressed={mode === 'mobile'} onClick={() => openHubDevice(id, 'mobile')}>{t('手机版')}</button>
          </div>
          {data.account
            ? <SheetAction icon={KeyRound} onClick={() => location.assign(hubChooser + '?change=1')}>{t('修改密码')}</SheetAction>
            : <SheetAction icon={Shield} onClick={() => location.assign('/admin/')}>{t('管理后台')}</SheetAction>}
          <SheetAction icon={LogOut} danger onClick={() => void signOutHub().catch(() => setError(true))}>{t('退出登录')}</SheetAction>
        </>}
    </Dialog>
  )
}
