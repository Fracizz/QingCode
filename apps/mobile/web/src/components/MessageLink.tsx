import { PreviewContext } from '../previewContext'
import { previewAddress } from '@qn/codex-client'
import { Copy, Download, ExternalLink, FileText } from 'lucide-react'
import { useContext, useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type Ref } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { t } from '@qn/codex-client'
import { copyWithFeedback } from '../clipboard'
import { Dialog, DialogHost, SheetAction } from './ui'

type LinkTarget =
  | { kind: 'web'; href: string }
  | { kind: 'file'; path: string; open: () => void; reference?: string; download?: () => void; downloadOnly?: boolean }

export function MessageLink({ link, children, imageButton }: {
  link: LinkTarget
  children: ReactNode
  imageButton?: { ref: Ref<HTMLButtonElement>; className: string; label?: string }
}) {
  const [menu, setMenu] = useState<{ label: string } | null>(null)
  const press = useRef<{ timer: number; x: number; y: number } | null>(null)
  const longPressed = useRef(false)
  useEffect(() => cancelPress, [])
  const native = Boolean(window.QnNative)
  const preview = useContext(PreviewContext)
  const host = useContext(DialogHost)
  const local = link.kind === 'web' && preview ? previewAddress(link.href) : null

  function cancelPress() {
    if (!press.current) return
    window.clearTimeout(press.current.timer)
    press.current = null
  }

  function showMenu(element: HTMLElement) {
    cancelPress()
    longPressed.current = true
    setMenu({ label: element.textContent?.trim() ?? '' })
  }

  const activate = () => {
    if (link.kind === 'file') (link.downloadOnly && link.download ? link.download : link.open)()
  }
  const trigger = {
    'aria-haspopup': 'dialog' as const,
    onPointerDown(event: PointerEvent<HTMLElement>) {
      longPressed.current = false
      cancelPress()
      if (event.pointerType !== 'touch' || !event.isPrimary) return
      const element = event.currentTarget
      press.current = { timer: window.setTimeout(() => showMenu(element), 500), x: event.clientX, y: event.clientY }
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const start = press.current
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancelPress()
    },
    onPointerUp: cancelPress,
    onPointerCancel: cancelPress,
    onContextMenu(event: MouseEvent<HTMLElement>) {
      event.preventDefault()
      event.stopPropagation()
      showMenu(event.currentTarget)
    },
    onClick(event: MouseEvent<HTMLElement>) {
      if (longPressed.current && event.detail > 0) {
        longPressed.current = false
        event.preventDefault()
        return
      }
      if (local && preview) {
        event.preventDefault()
        preview(local.href)
        return
      }
      activate()
    },
  }
  const close = () => setMenu(null)
  const copy = (value: string) => {
    // HTTP 网页的剪贴板回退需要在本次点击中选中弹层外的临时输入框。
    flushSync(close)
    void copyWithFeedback(value)
  }
  const openExternal = (href: string) => {
    close()
    if (!native) window.open(href, '_blank', 'noopener,noreferrer')
    else window.location.assign(href)
  }
  const reference = link.kind === 'file' ? link.reference : undefined

  return <>
    {imageButton ? <button type="button" ref={imageButton.ref} className={imageButton.className}
      aria-label={imageButton.label} {...trigger}>{children}</button>
      : link.kind === 'file'
      ? <span role="link" tabIndex={0} className="qn-path-link qn-message-link" {...trigger}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          activate()
        }}>{children}</span>
      : <a className="qn-message-link text-qn-accent underline" href={link.href}
        target={native ? undefined : '_blank'} rel="noreferrer" {...trigger}>
        {children}
      </a>}
    {menu && createPortal(<Dialog openedByLongPress title={t('链接操作')} onClose={close}>
      <div className="qn-sheet-actions">
        {link.kind === 'file' ? <>
          <SheetAction icon={FileText} onClick={() => { close(); link.open() }}>{t('打开文件')}</SheetAction>
          {link.download && <SheetAction icon={Download} onClick={() => { close(); link.download?.() }}>{t('下载')}</SheetAction>}
          <SheetAction icon={Copy} onClick={() => copy(link.path)}>{t('复制路径')}</SheetAction>
          {reference && <SheetAction icon={Copy} onClick={() => copy(reference)}>{t('复制引用')}</SheetAction>}
        </> : <>
          {local && preview && <SheetAction icon={ExternalLink} onClick={() => { close(); preview(local.href) }}>{t('预览开发服务')}</SheetAction>}
          <SheetAction icon={ExternalLink} onClick={() => openExternal(link.href)}>
            {native ? t('在默认浏览器中打开') : t('在新标签页中打开')}
          </SheetAction>
          <SheetAction icon={Copy} onClick={() => copy(link.href)}>{t('复制链接地址')}</SheetAction>
          {menu.label && <SheetAction icon={Copy} onClick={() => copy(menu.label)}>{t('复制链接文字')}</SheetAction>}
        </>}
      </div>
    </Dialog>, host ?? document.body)}
  </>
}
