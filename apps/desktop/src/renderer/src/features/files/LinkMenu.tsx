import { useState, type ComponentPropsWithoutRef, type ReactElement } from 'react'
import { Copy, ExternalLink, FileText, LocateFixed } from 'lucide-react'
import { ContextMenu } from 'radix-ui'
import { isWebLink, t } from '@qn/codex-client'
import { ContextMenuContent, ContextMenuItem } from '../../components/primitives'
import { openBrowserPreviewLink } from '../../lib/browserPreview'
import { copyText } from '../../lib/clipboard'
import type { BrowserPreviewContext } from '../../store/browserPreview'
import { useTargets } from '../../store/targets'
import { canRevealInExplorer, revealInExplorer } from '../explorer/revealInExplorer'

export type LinkTarget =
  | { kind: 'web'; href: string }
  | { kind: 'file'; targetId: string; path: string; open: () => void; reference?: string }

async function openExternalLink(href: string): Promise<void> {
  const opened = await window.qn?.openExternalLink?.(href).catch(() => false)
  if (!opened) useTargets.setState({ notice: t('无法打开链接') })
}

async function copyLink(value: string, confirmation: string): Promise<void> {
  useTargets.setState({ notice: await copyText(value) ? confirmation : t('复制失败') })
}

export function CopyLinkTextItem({ label }: { label: string }) {
  if (!label) return null
  return <ContextMenuItem icon={<Copy size={14} />}
    onSelect={() => void copyLink(label, t('已复制'))}>{t('复制链接文字')}</ContextMenuItem>
}

export function LinkMenuItems({ link, label = '' }: { link: LinkTarget; label?: string }) {
  if (link.kind === 'file') {
    const { targetId, path, open, reference } = link
    return <>
      <ContextMenuItem icon={<FileText size={14} />} onSelect={open}>{t('打开文件')}</ContextMenuItem>
      {canRevealInExplorer(targetId, path) && <ContextMenuItem icon={<LocateFixed size={14} />}
        onSelect={() => revealInExplorer(targetId, path)}>{t('在资源管理器中定位')}</ContextMenuItem>}
      <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyLink(path, t('已复制路径'))}>{t('复制路径')}</ContextMenuItem>
      {reference && <ContextMenuItem icon={<Copy size={14} />}
        onSelect={() => void copyLink(reference, t('已复制引用'))}>{t('复制引用')}</ContextMenuItem>}
    </>
  }
  const { href } = link
  return <>
    <ContextMenuItem icon={<ExternalLink size={14} />} onSelect={() => void openExternalLink(href)}>{t('在默认浏览器中打开')}</ContextMenuItem>
    <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyLink(href, t('已复制链接地址'))}>{t('复制链接地址')}</ContextMenuItem>
    <CopyLinkTextItem label={label} />
  </>
}

export function LinkMenu({ link, children }: { link: LinkTarget; children: ReactElement }) {
  const [label, setLabel] = useState('')
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild onContextMenu={(event) => {
        if (link.kind === 'web') setLabel(event.currentTarget.textContent?.trim() ?? '')
      }}>{children}</ContextMenu.Trigger>
      <ContextMenuContent aria-label={t('链接操作')}>
        <LinkMenuItems link={link} label={label} />
      </ContextMenuContent>
    </ContextMenu.Root>
  )
}

export function WebLink({ href, onClick, withMenu = true, previewContext, ...props }: ComponentPropsWithoutRef<'a'> & {
  href: string
  withMenu?: boolean
  previewContext?: BrowserPreviewContext | null
}) {
  const allowed = isWebLink(href)
  const anchor = <a {...props} href={allowed ? href : undefined} target="_blank" rel="noreferrer" onClick={(event) => {
    onClick?.(event)
    if (event.defaultPrevented || !allowed) return
    event.preventDefault()
    if (!openBrowserPreviewLink(href, previewContext)) void openExternalLink(href)
  }} />
  return allowed && withMenu ? <LinkMenu link={{ kind: 'web', href }}>{anchor}</LinkMenu> : anchor
}
