import { Check, ChevronDown, ChevronUp, Copy, Languages, LoaderCircle, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t, translateMessage, type ItemView } from '@qn/codex-client'
import type { TranslationMethod, TranslationScope, TranslationSettings } from '@qn/protocol'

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
        if (!result.enabled) {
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

  if (!settings?.configured || !settings.enabled) return null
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
  const label = settings.skipNext ? t('下一条发原文') : settings.pending ? t('正在翻译…') : settings.active
    ? t('发送时翻译为{language}', { language: settings.language }) : t('消息翻译')
  const configure = settings.canConfigure && !mobile ? onConfigure : undefined
  const shortcut = configure && !scope.threadId ? configure : undefined
  return <>
    <button type="button" aria-label={label} aria-pressed={settings.active} aria-expanded={shortcut ? undefined : open}
      className={mobile ? 'qn-icon-button shrink-0' : 'qn-button-subtle inline-flex shrink-0 items-center gap-1'}
      onClick={shortcut ?? (() => show(true))}>
      {settings.skipNext ? <X size={16} aria-hidden /> : settings.pending ? <LoaderCircle className="animate-spin" size={16} aria-hidden /> : <Languages size={16} aria-hidden />}
      {!mobile && settings.active && !settings.skipNext && <span className="max-w-16 truncate text-xs">{settings.language}</span>}
    </button>
    {open && dialog(<div className="qn-translation flex min-w-0 flex-col gap-3 whitespace-normal text-sm text-qn-text">
      <p className="text-qn-muted">{t('开启后，节点会把新消息正文发给翻译服务。历史消息和附件不会随请求上传。')}</p>
      <p className="break-all">{settings.model + ' · ' + settings.language}</p>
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

export function TranslationDetail({ value, copy }: {
  value: NonNullable<User['translation']>; copy: (text: string) => Promise<boolean>
}) {
  const [expanded, toggle] = useState(false)
  const [copied, mark] = useState(false)
  return <div className="qn-translation min-w-0 max-w-full self-end text-xs text-qn-muted">
    <button type="button" aria-expanded={expanded} className="qn-button-subtle qn-button-sm inline-flex items-center gap-1"
      onClick={() => toggle(!expanded)}>
      <Languages size={13} aria-hidden />
      {expanded ? t('收起译文') : t('已翻译为{language} · 查看译文', { language: value.language })}
      {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
    </button>
    {expanded && <div className="mt-1 rounded-lg border border-qn-border px-3 py-2 text-left">
      <div className="whitespace-pre-wrap break-words text-sm text-qn-text">{value.text}</div>
      <div className="mt-1 flex items-center justify-between gap-3">
        <span className="min-w-0 truncate">{value.model}</span>
        <button type="button" className="qn-button-subtle qn-button-sm inline-flex shrink-0 items-center gap-1"
          onClick={() => void copy(value.text).then(ok => { mark(ok); if (ok) setTimeout(() => mark(false), 1600) })}>
          {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? t('已复制') : t('复制译文')}
        </button>
      </div>
    </div>}
  </div>
}
