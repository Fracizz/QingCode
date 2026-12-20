import { t } from '@qn/codex-client'
import { ChevronRight, Monitor, Plus, QrCode, Trash2 } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'
import { browserDesktopLink, MAX_BROWSER_DESKTOPS, readBrowserDesktops, saveBrowserDesktops } from '../browserDesktops'
import { Button, Dialog, Field, Note } from './ui'

export function BrowserDesktops() {
  const [links, setLinks] = useState(readBrowserDesktops)
  const [open, setOpen] = useState(false)
  const [address, setAddress] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const camera = useRef<HTMLInputElement>(null)

  function save(next: string[]) {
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

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const link = browserDesktopLink(address, window.location.origin)
    if (!link) {
      setError(t('请输入另一台电脑的 HTTP 或 HTTPS 网页地址'))
      return
    }
    if (links.includes(link)) {
      setError(t('该地址已在列表中'))
      return
    }
    if (links.length >= MAX_BROWSER_DESKTOPS) {
      setError(t('最多保存 {count} 台其他电脑', { count: MAX_BROWSER_DESKTOPS }))
      return
    }
    if (save([...links, link])) setOpen(false)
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
          <h2 className="px-1 text-sm font-medium">{t('其他电脑')}</h2>
          {links.map((link) => (
            <div key={link} className="qn-connection-card">
              <a href={link} className="qn-row-trigger" aria-label={t('打开 {address}', { address: link })}>
                <span className="qn-connection-icon" aria-hidden><Monitor size={20} /></span>
                <span className="qn-row-copy break-all text-sm">{new URL(link).origin}</span>
              </a>
              <Button variant="ghost" className="qn-list-action qn-connection-menu"
                aria-label={t('移除 {address}', { address: link })} onClick={() => save(links.filter((value) => value !== link))}>
                <Trash2 size={17} aria-hidden />
              </Button>
            </div>
          ))}
        </section>
      )}
      {!open && error && <Note message={error} tone="error" onClose={() => setError(null)} />}
      <div className="qn-list-group qn-connection-actions">
        <button type="button" className="qn-row-trigger" aria-haspopup="dialog" onClick={() => { setAddress(''); setError(null); setOpen(true) }}>
          <span className="qn-connection-icon" aria-hidden><Plus size={20} strokeWidth={1.75} /></span>
          <span className="qn-row-copy qn-list-primary">{t('添加其他电脑')}</span>
          <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
        </button>
      </div>
      {open && (
        <Dialog title={t('添加其他电脑')} onClose={() => { if (!scanning) { setOpen(false); setError(null) } }}>
          <form onSubmit={add}>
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
          </form>
        </Dialog>
      )}
    </>
  )
}
