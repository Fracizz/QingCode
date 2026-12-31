import { conversationServiceUrls, localServices, t, type ItemView } from '@qn/codex-client'
import { ChevronDown, Globe } from 'lucide-react'
import { useMemo } from 'react'
import { cn } from '../lib/cn'
import { openBrowserPreviewLink } from '../lib/browserPreview'
import type { BrowserPreviewContext } from '../store/browserPreview'
import { Menu, MenuContent, MenuItem, MenuTrigger } from './primitives'

type Props = {
  /** 决定 SSH 转发到哪台目标机，以及允许在哪个工作区批注。 */
  source: BrowserPreviewContext
  /** auto 在窄聊天区只留图标，icon 始终只显示图标。 */
  size?: 'full' | 'auto' | 'icon'
  className?: string
}

/** 本机服务的预览入口：只有一个地址时直接打开，多个时先选择。 */
export function LocalServiceButton({ urls, source, size = 'full', className }: Props & { urls: readonly string[] | undefined }) {
  const services = useMemo(() => localServices(urls ?? []), [urls])
  const [first] = services
  // 浏览器里的完整工作台没有内置预览。
  if (!first || !window.qn?.browserPreview) return null
  const several = services.length > 1
  const label = several ? t('预览本机服务（{count}）', { count: services.length }) : t('在内置浏览器预览 {url}', { url: first.url })
  const labelClass = size === 'icon' ? 'sr-only' : size === 'auto' ? '@max-[40rem]:sr-only' : undefined
  const button = (
    <button type="button" aria-label={label} data-qn-tip={label}
      className={cn('flex h-6 max-w-44 shrink-0 items-center gap-1 rounded-md bg-qn-fg/5 px-1.5 text-ui-xs text-qn-muted hover:bg-qn-fg/10 hover:text-qn-text focus-visible:outline-qn-outline-hover', className)}
      onClick={several ? undefined : () => openBrowserPreviewLink(first.url, source)}>
      <Globe size={12} className="shrink-0" aria-hidden />
      <span className={cn('truncate', labelClass)}>{first.label}</span>
      {several && <ChevronDown size={12} className="shrink-0" aria-hidden />}
    </button>
  )
  return several ? (
    <Menu>
      <MenuTrigger asChild>{button}</MenuTrigger>
      <MenuContent align="end" className="qn-chat-float max-w-80" aria-label={label}>
        {services.map(({ url, label: address }) => (
          <MenuItem key={url} icon={<Globe size={14} aria-hidden />} onSelect={() => openBrowserPreviewLink(url, source)}>{address}</MenuItem>
        ))}
      </MenuContent>
    </Menu>
  ) : button
}

/** 主聊和侧聊：地址取自已加载的命令输出。 */
export function ChatServiceButton({ items, ...props }: Props & { items: readonly ItemView[] }) {
  const urls = useMemo(() => conversationServiceUrls(items), [items])
  return <LocalServiceButton urls={urls} {...props} />
}
