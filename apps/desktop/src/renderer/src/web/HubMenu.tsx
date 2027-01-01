import { t } from '@qn/codex-client'
import { hubChooser, hubView, loadHubMenu, openHubDevice, signOutHub, type HubMenuData } from '@qn/codex-client/browser/hubPortal'
import { Check, ChevronsUpDown, KeyRound, LogOut, Monitor, Shield } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from '../components/primitives'
import { SidebarNavItem } from '../components/shell/SidebarNavItem'

export function HubMenu({ id, name }: { id: string; name: string }) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<HubMenuData>()
  const [error, setError] = useState(false)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setError(false)
    setData(undefined)
    loadHubMenu(controller.signal).then(setData, () => {
      if (!controller.signal.aborted) setError(true)
    })
    return () => controller.abort()
  }, [open])

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger asChild>
        <SidebarNavItem icon={Monitor} label={name} aria-label={t('切换电脑 · {name}', { name })}
          className="shrink-0 [&>span]:min-w-0 [&>span]:truncate">
          <ChevronsUpDown size={14} aria-hidden className="shrink-0 text-qn-muted" />
        </SidebarNavItem>
      </MenuTrigger>
      <MenuContent side="top" className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 overflow-y-auto">
        {error ? <>
          <MenuLabel>{t('连接 Hub 失败，请稍后重试。')}</MenuLabel>
          <MenuItem icon={<Monitor size={14} aria-hidden />} onSelect={() => location.assign(hubChooser)}>{t('返回 Hub 选择电脑')}</MenuItem>
        </>
          : !data ? <MenuLabel>{t('正在连接…')}</MenuLabel> : <>
            <MenuLabel className="truncate">{data.account ? data.account + data.suffix : t('管理员')}</MenuLabel>
            {data.devices.map(device => (
              <MenuItem key={device.id} disabled={!device.online} aria-current={device.id === id || undefined}
                icon={<Monitor size={14} aria-hidden />}
                hint={device.id === id ? <Check size={14} className="text-qn-text" aria-hidden /> : device.online ? t('在线') : t('离线')}
                onSelect={() => { if (device.id !== id) openHubDevice(device.id) }}>{device.name}</MenuItem>
            ))}
            <MenuSeparator />
            <MenuLabel>{t('界面模式')}</MenuLabel>
            <MenuRadioGroup value={hubView()}>
              <MenuRadioItem value="auto" onSelect={() => openHubDevice(id, 'auto')}>{t('自动')}</MenuRadioItem>
              <MenuRadioItem value="desktop" onSelect={() => openHubDevice(id, 'desktop')}>{t('电脑版')}</MenuRadioItem>
              <MenuRadioItem value="mobile" onSelect={() => openHubDevice(id, 'mobile')}>{t('手机版')}</MenuRadioItem>
            </MenuRadioGroup>
            <MenuSeparator />
            {data.account
              ? <MenuItem icon={<KeyRound size={14} aria-hidden />} onSelect={() => location.assign(hubChooser + '?change=1')}>{t('修改密码')}</MenuItem>
              : <MenuItem icon={<Shield size={14} aria-hidden />} onSelect={() => location.assign('/admin/')}>{t('管理后台')}</MenuItem>}
            <MenuItem danger icon={<LogOut size={14} aria-hidden />} onSelect={event => {
              event.preventDefault()
              void signOutHub().catch(() => setError(true))
            }}>{t('退出登录')}</MenuItem>
          </>}
      </MenuContent>
    </Menu>
  )
}
