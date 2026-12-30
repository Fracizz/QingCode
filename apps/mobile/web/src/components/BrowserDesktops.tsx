import { t } from '@qn/codex-client'
import { ChevronRight, Monitor, Pencil, Plus, QrCode, Trash2 } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'
import { browserDesktopLink, MAX_BROWSER_DESKTOPS, readBrowserDesktops, saveBrowserDesktops, type BrowserDesktop } from '../browserDesktops'
import { DeviceSortDialog } from './AccountMachines'
import { ComputerIcon } from './deviceIcons'
import { Button, Dialog, Field, Note } from './ui'

export function BrowserDesktops() {
  const [links, setLinks] = useState(readBrowserDesktops)
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<BrowserDesktop | null>(null)
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const camera = useRef<HTMLInputElement>(null)

  function edit(item: BrowserDesktop | null) {
    setEditing(item)
    setName(item?.name ?? '')
    setAddress(item?.link ?? '')
    setError(null)
    setOpen(true)
  }

  function save(next: BrowserDesktop[]) {
    try {
      saveBrowserDesktops(next)
      setLinks(next)
      setError(null)
      return true
    } catch {
      setError(t('无法保存电脑地址'))
      return false
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const link = browserDesktopLink(address, window.location.origin)
    if (!link) {
      setError(t('请输入另一台电脑的 HTTP 或 HTTPS 网页地址'))
      return
    }
    if (links.some((item) => item !== editing && item.link === link)) {
      setError(t('该地址已在列表中'))
      return
    }
    if (!editing && links.length >= MAX_BROWSER_DESKTOPS) {
      setError(t('最多保存 {count} 台其他电脑', { count: MAX_BROWSER_DESKTOPS }))
      return
    }
    const entry = { link, name: name.trim() }
    if (save(editing ? links.map((item) => item === editing ? entry : item) : [...links, entry])) setOpen(false)
  }

  async function scan(file: File) {
    setScanning(true)
    setError(null)
    try {
      const { readWebQrFile } = await import('../browserQr')
      const raw = await readWebQrFile(file, (value) => Boolean(browserDesktopLink(value, window.location.origin)))
      const link = browserDesktopLink(raw, window.location.origin)
      if (link) {
        setAddress(link)
        return
      }
      setError(t('未识别到手机网页二维码'))
    } catch {
      setError(t('未识别到手机网页二维码'))
    } finally {
      setScanning(false)
    }
  }

  return (
    <>
      {links.length > 0 && (
        <section className="qn-connection-list mt-4" aria-label={t('其他电脑')}>
          <div className="col-span-full flex items-center justify-between px-1">
            <h2 className="text-sm font-medium">{t('其他电脑')}</h2>
            <DeviceSortDialog devices={links} itemKey={(item) => item.link} icon={() => ComputerIcon}
              label={(item) => item.name || new URL(item.link).host} onChange={save} />
          </div>
          {links.map((item) => {
            const url = new URL(item.link)
            const label = item.name || url.host
            return (
              <div key={item.link} className="qn-connection-card">
                <a href={item.link} className="qn-row-trigger min-w-0" aria-label={t('打开 {address}', { address: label })}>
                  <span className="qn-connection-icon" aria-hidden><Monitor size={20} /></span>
                  <span className="qn-row-copy qn-connection-details">
                    <span className="qn-list-primary qn-clamp-2 break-all">{label}</span>
                    <span className="qn-subtitle qn-connection-address">{item.name ? url.origin : url.protocol === 'https:' ? 'HTTPS' : 'HTTP'}</span>
                  </span>
                </a>
                <Button variant="ghost" className="qn-list-action qn-connection-menu" aria-haspopup="dialog"
                  aria-label={t('编辑 {name}', { name: label })} onClick={() => edit(item)}>
                  <Pencil size={17} aria-hidden />
                </Button>
              </div>
            )
          })}
        </section>
      )}
      {!open && error && <Note message={error} tone="error" onClose={() => setError(null)} />}
      <div className="qn-list-group qn-connection-actions">
        <button type="button" className="qn-row-trigger" aria-haspopup="dialog" onClick={() => edit(null)}>
          <span className="qn-connection-icon" aria-hidden><Plus size={20} strokeWidth={1.75} /></span>
          <span className="qn-row-copy qn-list-primary">{t('添加其他电脑')}</span>
          <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
        </button>
      </div>
      {open && (
        <Dialog title={editing ? t('编辑电脑') : t('添加其他电脑')} onClose={() => { if (!scanning) { setOpen(false); setError(null) } }}>
          <form onSubmit={submit}>
            <Field label={t('电脑备注（可选）')}>
              <input className="qn-input" value={name} autoComplete="off" onChange={(event) => setName(event.target.value)} />
            </Field>
            <Field label={t('手机网页地址')} hint={t('可拍摄或选择电脑端的网页二维码。')}>
              <input className="qn-input" type="url" required value={address} maxLength={512} autoCapitalize="none" spellCheck={false}
                onChange={(event) => { setAddress(event.target.value); setError(null) }} />
            </Field>
            {error && <div role="alert"><Note message={error} tone="error" /></div>}
            <div className="flex gap-2">
              <input ref={camera} type="file" accept="image/*" hidden onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void scan(file)
              }} />
              <Button variant="ghost" disabled={scanning} onClick={() => camera.current?.click()}>
                <QrCode size={17} aria-hidden />{scanning ? t('正在识别二维码…') : t('扫描网页二维码')}
              </Button>
              <Button type="submit" variant="primary" className="flex-1" disabled={scanning}>{t('保存')}</Button>
            </div>
            {editing && <Button className="mt-3 w-full" variant="danger" disabled={scanning}
              onClick={() => { if (save(links.filter((item) => item !== editing))) setOpen(false) }}>
              <Trash2 size={17} aria-hidden />{t('移除此地址')}
            </Button>}
          </form>
        </Dialog>
      )}
    </>
  )
}
