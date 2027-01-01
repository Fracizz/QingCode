import { Languages, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { t, translateMessage, translationEnabledFor } from '@qn/codex-client'
import { AUTO_TRANSLATION_LANGUAGE, type TranslationMethod, type TranslationRequest, type TranslationScope, type TranslationSettings } from '@qn/protocol'
import { useRegisterManualReply } from './ReplyTranslationScope'
import { ThinkingIndicator } from './ThinkingIndicator'
import { TurnElapsed } from './TurnElapsed'

type Props = {
  scope: TranslationScope
  mobile?: boolean
  onConfigure?: () => void
  /** A new chat has no thread to hold the one-time skip, so the client keeps it with the draft. */
  draft?: { skip: boolean; onSkip: (skip: boolean) => void }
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

// Only the desktop web workbench keeps a shortcut to re-enable a disabled node.
function controlVisible(settings: TranslationSettings, agent: string, allowEnableNode: boolean) {
  return translationEnabledFor(allowEnableNode ? { ...settings, enabled: true } : settings, agent)
}

export function TranslationButton({ scope, request, subscribe, dialog, mobile, onConfigure, draft }: Props) {
  const [settings, set] = useState<TranslationSettings>()
  const [open, show] = useState(false)
  const [error, report] = useState('')
  const [busy, wait] = useState<TranslationMethod | 'reset'>()
  const revision = useRef(0)
  const allowEnableNode = !mobile && !onConfigure
  const latest = useRef({ request, scope, allowEnableNode })
  latest.current = { request, scope, allowEnableNode }
  const translateReply = useCallback(async (params: Omit<TranslationRequest['translation.reply']['params'], 'agent'>) =>
    await latest.current.request('translation.reply', { ...params, agent: latest.current.scope.agent }) as TranslationRequest['translation.reply']['result'], [])
  useRegisterManualReply(settings?.active && settings.translateReplies && settings.replyMode === 'manual'
    ? scope.threadId : undefined, translateReply)
  // The parent keys this component by connection, target, agent and thread.
  useEffect(() => {
    const load = async () => {
      const version = ++revision.current
      try {
        const result = await latest.current.request('translation.read', latest.current.scope) as TranslationSettings
        if (version !== revision.current || typeof result?.active !== 'boolean') return
        if (!controlVisible(result, latest.current.scope.agent, latest.current.allowEnableNode)) {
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

  if (!settings?.configured || !controlVisible(settings, scope.agent, allowEnableNode)) return null
  const active = settings.enabled && settings.active
  const close = () => {
    show(false)
    report('')
  }
  const run = async (method: TranslationMethod, args: object = {}, target: TranslationScope = scope) => {
    report('')
    wait('enabled' in args && args.enabled === null ? 'reset' : method)
    try {
      let result = await request(method, { ...target, ...args })
      if (target !== scope) result = await request('translation.read', scope)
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
  const skipDraft = !scope.threadId && active && draft?.skip === true
  const skipping = settings.skipNext || skipDraft
  const label = skipDraft ? t('首条消息发原文') : settings.skipNext ? t('下一条发原文') : settings.pending ? t('正在翻译…') : active
    ? enabledLabel : t('消息翻译')
  const configure = settings.canConfigure && !mobile ? onConfigure : undefined
  const shortcut = configure && !scope.threadId && !(draft && active) ? configure : undefined
  return <>
    <button type="button" aria-label={label} aria-pressed={active} aria-expanded={shortcut ? undefined : open}
      data-qn-tip={mobile ? undefined : label}
      className={mobile ? 'qn-icon-button relative shrink-0' : 'qn-button-subtle relative inline-flex shrink-0 items-center gap-1'}
      onClick={shortcut ?? (() => show(true))}>
      <Languages size={16} aria-hidden />
      {skipping && <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-qn-warn forced-colors:outline" />}
      {!mobile && active && !skipping && <span className="max-w-16 truncate text-xs">{automatic ? t('自动') : language}</span>}
    </button>
    {open && dialog(<div className="qn-translation flex min-w-0 flex-col gap-3 whitespace-normal text-sm text-qn-text">
      <p className="text-qn-muted">{t('节点仅向翻译服务发送待翻译的内容，不附带对话历史或附件。')}</p>
      <p className="wrap-anywhere">{settings.model + ' · ' + language}</p>
      <p className="text-xs text-qn-muted">{t('节点已翻译 {count} 次，共 {tokens} tokens', { count: settings.requests, tokens: settings.tokens })}</p>
      {settings.pending && <button type="button" className={action} disabled={!!busy}
        onClick={() => void run('translation.cancel')}>{progress('translation.cancel')}{t('取消翻译')}</button>}
      {!scope.threadId && active && draft && <button type="button" className={action} disabled={!!busy}
        onClick={() => { draft.onSkip(!draft.skip); close() }}>{draft.skip ? t('取消首条消息发原文') : t('首条消息发原文')}</button>}
      {scope.threadId && active && !settings.pending &&
        <button type="button" className={action} disabled={!!busy} onClick={() => void run('translation.skip', { skip: !settings.skipNext })}>
          {progress('translation.skip')}{settings.skipNext ? t('取消下一条发原文') : t('此对话下一条发原文（所有设备）')}
        </button>}
      <button type="button" className="qn-button flex items-center justify-center gap-1" disabled={!!busy}
        onClick={() => void run('translation.toggle', { enabled: !active }, settings.enabled ? scope : { agent: scope.agent })}>
        {progress('translation.toggle')}{scope.threadId && settings.enabled ? (active ? t('关闭此对话的翻译') : t('开启此对话的翻译'))
          : active ? t('关闭节点默认翻译') : t('开启节点默认翻译')}
      </button>
      {settings.enabled && settings.override !== null && <button type="button" className={action} disabled={!!busy}
        onClick={() => void run('translation.toggle', { enabled: null })}>{progress('reset')}{t('跟随节点默认设置')}</button>}
      {configure && <button type="button" disabled={!!busy} className={action}
        onClick={() => { close(); configure() }}>{t('配置节点翻译服务')}</button>}
      {error && <p role="alert" className="break-words text-qn-danger">{error}</p>}
    </div>, close)}
  </>
}

export function TranslationProgress({ since }: { since: number }) {
  return <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-qn-muted">
    <ThinkingIndicator />
    <span role="status">{t('正在翻译…')}</span>
    <TurnElapsed since={since} />
  </span>
}
