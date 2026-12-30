import { Check, Copy, Languages, LoaderCircle } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t, translateMessage, translationEnabledFor, type ItemView } from '@qn/codex-client'
import { AUTO_TRANSLATION_LANGUAGE, type TranslationMethod, type TranslationScope, type TranslationSettings } from '@qn/protocol'
import { PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'
import { ThinkingIndicator } from './ThinkingIndicator'
import { TurnElapsed } from './TurnElapsed'
import { IconButton } from './ui'

type User = Extract<ItemView, { kind: 'user' }>
type Props = {
  scope: TranslationScope
  mobile?: boolean
  onConfigure?: () => void
  request: (method: TranslationMethod, params: unknown) => Promise<unknown>
  subscribe: (load: () => void) => () => void
  dialog: (body: ReactNode, close: () => void) => ReactNode
}

const action = 'qn-button-subtle flex items-center justify-center gap-1'

export function translationLanguageLabel(language: string) {
  if (language === AUTO_TRANSLATION_LANGUAGE) return t('自动检测 · 中英互译')
  if (language === 'English') return t('英语')
  if (language === 'Simplified Chinese') return t('简体中文')
  return language
}

export function TranslationButton({ scope, request, subscribe, dialog, mobile, onConfigure }: Props) {
  const [settings, set] = useState<TranslationSettings>()
  const [open, show] = useState(false)
  const [error, report] = useState('')
  const [busy, wait] = useState<TranslationMethod | 'reset'>()
  const revision = useRef(0)
  const latest = useRef({ request, scope })
  latest.current = { request, scope }
  // The parent keys this component by connection, target, agent and thread.
  useEffect(() => {
    const load = async () => {
      const version = ++revision.current
      try {
        const result = await latest.current.request('translation.read', latest.current.scope) as TranslationSettings
        if (version !== revision.current || typeof result?.active !== 'boolean') return
        if (!translationEnabledFor(result, latest.current.scope.agent)) {
          show(false)
          report('')
        }
        set(result)
      } catch { /* Older daemons do not have translation settings. */ }
    }
    void load()
    const off = subscribe(load)
    return () => { ++revision.current; off() }
  }, [])

  if (!settings?.configured || !translationEnabledFor(settings, scope.agent)) return null
  const close = () => {
    show(false)
    report('')
  }
  const run = async (method: TranslationMethod, args: object = {}) => {
    report('')
    wait('enabled' in args && args.enabled === null ? 'reset' : method)
    try {
      const result = await request(method, { ...scope, ...args })
      ++revision.current
      set(result as TranslationSettings)
      close()
    } catch (e) {
      report(e instanceof Error ? translateMessage(e.message) : t('翻译服务不可用'))
    } finally { wait(undefined) }
  }
  const progress = (method: typeof busy) => busy === method && <LoaderCircle aria-hidden size={14} className="animate-spin" />
  const automatic = settings.language === AUTO_TRANSLATION_LANGUAGE
  const language = translationLanguageLabel(settings.language)
  const enabledLabel = automatic ? t('发送时自动中英互译') : t('发送时翻译为{language}', { language })
  const label = settings.skipNext ? t('下一条发原文') : settings.pending ? t('正在翻译…') : settings.active
    ? enabledLabel : t('消息翻译')
  const configure = settings.canConfigure && !mobile ? onConfigure : undefined
  const shortcut = configure && !scope.threadId ? configure : undefined
  return <>
    <button type="button" aria-label={label} aria-pressed={settings.active} aria-expanded={shortcut ? undefined : open}
      data-qn-tip={mobile ? undefined : label}
      className={mobile ? 'qn-icon-button relative shrink-0' : 'qn-button-subtle relative inline-flex shrink-0 items-center gap-1'}
      onClick={shortcut ?? (() => show(true))}>
      <Languages size={16} aria-hidden />
      {settings.skipNext && <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-qn-warn forced-colors:outline" />}
      {!mobile && settings.active && !settings.skipNext && <span className="max-w-16 truncate text-xs">{automatic ? t('自动') : language}</span>}
    </button>
    {open && dialog(<div className="qn-translation flex min-w-0 flex-col gap-3 whitespace-normal text-sm text-qn-text">
      <p className="text-qn-muted">{t('开启后，节点会把新消息正文发给翻译服务。历史消息和附件不会随请求上传。')}</p>
      <p className="wrap-anywhere">{settings.model + ' · ' + language}</p>
      <p className="text-xs text-qn-muted">{t('节点已翻译 {count} 次，共 {tokens} tokens', { count: settings.requests, tokens: settings.tokens })}</p>
      {settings.pending && <button type="button" className={action} disabled={!!busy}
        onClick={() => void run('translation.cancel')}>{progress('translation.cancel')}{t('取消翻译')}</button>}
      {scope.threadId && settings.active && !settings.pending &&
        <button type="button" className={action} disabled={!!busy} onClick={() => void run('translation.skip', { skip: !settings.skipNext })}>
          {progress('translation.skip')}{settings.skipNext ? t('取消下一条发原文') : t('此对话下一条发原文（所有设备）')}
        </button>}
      <button type="button" className="qn-button flex items-center justify-center gap-1" disabled={!!busy}
        onClick={() => void run('translation.toggle', { enabled: !settings.active })}>
        {progress('translation.toggle')}{scope.threadId ? (settings.active ? t('关闭此对话的翻译') : t('开启此对话的翻译'))
          : settings.active ? t('关闭节点默认翻译') : t('开启节点默认翻译')}
      </button>
      {settings.override !== null && <button type="button" className={action} disabled={!!busy}
        onClick={() => void run('translation.toggle', { enabled: null })}>{progress('reset')}{t('跟随节点默认设置')}</button>}
      {configure && <button type="button" disabled={!!busy} className={action}
        onClick={() => { close(); configure() }}>{t('配置节点翻译服务')}</button>}
      {error && <p role="alert" className="break-words text-qn-danger">{error}</p>}
    </div>, close)}
  </>
}

type DetailProps = {
  value: NonNullable<User['translation']>
  copy: (text: string, from: HTMLButtonElement) => Promise<boolean>
}

export function TranslationProgress({ since }: { since: number }) {
  return <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-qn-muted">
    <ThinkingIndicator />
    <span role="status">{t('正在翻译…')}</span>
    <TurnElapsed since={since} />
  </span>
}

export function TranslationAction({ value, copy }: DetailProps) {
  const label = t('查看译文')
  const title = t('译文 · {language}', { language: translationLanguageLabel(value.language) })
  return <PopoverRoot>
    <PopoverTrigger asChild>
      <IconButton label={label} tooltip={false} data-qn-tip={label} size="sm" className="data-[state=open]:bg-qn-hover">
        <Languages size={14} aria-hidden />
      </IconButton>
    </PopoverTrigger>
    <PopoverContent align="end" aria-label={title}
      className="qn-chat-float qn-scroll w-96 max-w-(--radix-popover-content-available-width) max-h-[min(24rem,var(--radix-popover-content-available-height))] overflow-auto rounded-xl p-3">
      <h3 className="mb-2 wrap-anywhere text-ui-sm font-medium text-qn-text">{title}</h3>
      <TranslationDetail value={value} copy={copy} />
    </PopoverContent>
  </PopoverRoot>
}

export function TranslationDetail({ value, copy }: DetailProps) {
  const [copied, mark] = useState(false)
  const copyLabel = copied ? t('已复制') : t('复制译文')
  return <div className="qn-translation-detail min-w-0 text-start text-xs text-qn-muted">
    <p className="whitespace-pre-wrap wrap-anywhere font-(family-name:--qn-chat-font-family) text-[length:var(--qn-chat-font-size,var(--chat-font,14px))] leading-[1.7] text-qn-text" dir="auto">{value.text}</p>
    <div className="mt-1 flex items-center justify-between gap-2">
      <span className="min-w-0 wrap-anywhere">{value.model}</span>
      <IconButton label={copyLabel} tooltip={false} data-qn-tip={copyLabel} size="sm" className="qn-translation-copy"
        onClick={event => void copy(value.text, event.currentTarget).then(ok => { mark(ok); if (ok) setTimeout(() => mark(false), 1600) })}>
        {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      </IconButton>
    </div>
  </div>
}
