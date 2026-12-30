import { Check, ChevronDown, ChevronUp, Copy, Languages, LoaderCircle, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t, translateMessage, type ItemView } from '@qn/codex-client'
import { OPENCODE_BASE, type TranslationMethod, type TranslationScope, type TranslationSettings, type TranslationUpdate } from '@qn/protocol'

type User = Extract<ItemView, { kind: 'user' }>
type Props = {
  scope: TranslationScope
  mobile?: boolean
  request: (method: TranslationMethod, params: unknown) => Promise<unknown>
  subscribe: (load: () => void) => () => void
  dialog: (body: ReactNode, close: () => void) => ReactNode
}

const action = 'qn-button-subtle flex items-center justify-center gap-1'
const input = 'mt-1 block w-full rounded-lg border border-qn-outline bg-qn-panel px-2 py-1.5 text-sm text-qn-text focus:outline-qn-accent'

export function TranslationButton({ scope, request, subscribe, dialog, mobile }: Props) {
  const [settings, set] = useState<TranslationSettings>()
  const [open, show] = useState(false)
  const [error, report] = useState('')
  const [busy, wait] = useState(false)
  const [editing, edit] = useState(false)
  const [clearing, clear] = useState(false)
  const [draft, change] = useState<TranslationUpdate>()
  const [models, list] = useState<string[]>()
  const [preview, test] = useState('')
  const revision = useRef(0)
  const latest = useRef({ request, scope })
  latest.current = { request, scope }
  // The parent keys this component by connection, target, agent and thread.
  useEffect(() => {
    const load = async () => {
      const version = ++revision.current
      try {
        const result = await latest.current.request('translation.read', latest.current.scope) as TranslationSettings
        if (version === revision.current && typeof result?.active === 'boolean') set(result)
      } catch { /* Older daemons do not have translation settings. */ }
    }
    void load()
    const off = subscribe(load)
    return () => { ++revision.current; off() }
  }, [])

  if (!settings) return null
  const close = () => {
    show(false)
    edit(false)
    clear(false)
    change(undefined)
    report('')
    list(undefined)
    test('')
  }
  const configure = () => {
    const { baseUrl, model, language, replyChinese, enabled } = settings
    change({ baseUrl, model, language, replyChinese, enabled })
    edit(true)
  }
  const run = async (method: TranslationMethod, args: object = {}) => {
    report('')
    test('')
    wait(true)
    try {
      const result = await request(method, { ...scope, ...args })
      if (method === 'translation.models') list(result as string[])
      else if (method === 'translation.test') test(result as string)
      else {
        ++revision.current
        set(result as TranslationSettings)
        close()
      }
    } catch (e) {
      report(e instanceof Error ? translateMessage(e.message) : t('翻译服务不可用'))
    } finally { wait(false) }
  }
  const label = settings.skipNext ? t('下一条发原文') : settings.pending ? t('正在翻译…') : settings.active
    ? t('发送时翻译为{language}', { language: settings.language }) : t('消息翻译')
  const admin = settings.canConfigure && !mobile
  return <>
    <button type="button" aria-label={label} aria-pressed={settings.active} aria-expanded={open}
      className={mobile ? 'qn-icon-button shrink-0' : 'qn-button-subtle inline-flex shrink-0 items-center gap-1'}
      onClick={() => show(true)}>
      {settings.skipNext ? <X size={16} aria-hidden /> : settings.pending ? <LoaderCircle className="animate-spin" size={16} aria-hidden /> : <Languages size={16} aria-hidden />}
      {!mobile && settings.active && !settings.skipNext && <span className="max-w-16 truncate text-xs">{settings.language}</span>}
    </button>
    {open && dialog(<div className="qn-translation flex min-w-0 flex-col gap-3 whitespace-normal text-sm text-qn-text">
      <p className="text-qn-muted">{t('开启后，节点会把新消息正文发给翻译服务。历史消息和附件不会随请求上传。')}</p>
      {editing && draft ? <>
        <div className="flex flex-wrap gap-1">
          <button type="button" className={action} onClick={() => {
            change({ ...draft, baseUrl: OPENCODE_BASE, model: 'deepseek-v4.1-flash', apiKey: undefined })
            list(undefined)
          }}>OpenCode</button>
          <button type="button" className={action} onClick={() => {
            change({ ...draft, baseUrl: '', model: '', apiKey: undefined })
            list(undefined)
          }}>{t('自定义兼容接口')}</button>
        </div>
        <label>API Base URL<input className={input} value={draft.baseUrl} placeholder="https://…/v1"
          onChange={e => { change({ ...draft, baseUrl: e.target.value, apiKey: undefined }); list(undefined) }} /></label>
        <label>API Key<input type="password" autoComplete="new-password" className={input}
          placeholder={draft.baseUrl === settings.baseUrl && settings.hasKey ? t('已配置，留空保留') : t('按服务商要求填写')}
          value={draft.apiKey ?? ''} onChange={e => { change({ ...draft, apiKey: e.target.value || undefined }); list(undefined) }} /></label>
        <p className="text-xs text-qn-muted">{t('密钥以明文保存在目标机的翻译配置文件中。请使用独立密钥。')}</p>
        <label>{t('翻译模型')}<input className={input} value={draft.model}
          onChange={e => change({ ...draft, model: e.target.value })} /></label>
        <button type="button" className={action + ' self-start'} disabled={busy}
          onClick={() => void run('translation.models', draft)}>{t('获取模型')}</button>
        {models && <div className="max-h-36 overflow-y-auto">
          {!models.length && t('没有可用模型')}
          {models.map(id => <button key={id} type="button" className={action + ' w-full justify-start break-all'}
            onClick={() => { change({ ...draft, model: id }); list(undefined) }}>{id}</button>)}
        </div>}
        <label>{t('目标语言')}<input className={input} value={draft.language}
          onChange={e => change({ ...draft, language: e.target.value })} /></label>
        <button type="button" role="switch" aria-checked={draft.replyChinese} className={action + ' justify-between'}
          onClick={() => change({ ...draft, replyChinese: !draft.replyChinese })}>
          {t('要求 Agent 用简体中文回复')}{draft.replyChinese ? <Check size={16} /> : <X size={16} />}
        </button>
        <button type="button" role="switch" aria-checked={draft.enabled} className={action + ' justify-between'}
          onClick={() => change({ ...draft, enabled: !draft.enabled })}>
          {t('此节点默认开启')}{draft.enabled ? <Check size={16} /> : <X size={16} />}
        </button>
        {preview && <p className="whitespace-pre-wrap break-words rounded-lg bg-qn-hover p-2">{preview}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={action} disabled={busy} onClick={() => void run('translation.test', draft)}>{t('测试翻译')}</button>
          <button type="button" className="qn-button" disabled={busy}
            onClick={() => void run('translation.configure', draft)}>{t('保存')}</button>
        </div>
      </> : <>
        <p className="break-all">{settings.configured ? settings.model + ' · ' + settings.language : t('请先在电脑上配置节点翻译服务')}</p>
        <p className="text-xs text-qn-muted">{t('节点已翻译 {count} 次，共 {tokens} tokens', { count: settings.requests, tokens: settings.tokens })}</p>
        {settings.pending && <button type="button" className={action} disabled={busy}
          onClick={() => void run('translation.cancel')}>{t('取消翻译')}</button>}
        {scope.threadId && settings.active && !settings.pending &&
          <button type="button" className={action} disabled={busy} onClick={() => void run('translation.skip', { skip: !settings.skipNext })}>
            {settings.skipNext ? t('取消下一条发原文') : t('此对话下一条发原文（所有设备）')}
          </button>}
        <button type="button" className="qn-button" disabled={busy || !settings.configured}
          onClick={() => void run('translation.toggle', { enabled: !settings.active })}>
          {scope.threadId ? (settings.active ? t('关闭此对话的翻译') : t('开启此对话的翻译'))
            : settings.active ? t('关闭节点默认翻译') : t('开启节点默认翻译')}
        </button>
        {settings.override !== null && <button type="button" className={action} disabled={busy}
          onClick={() => void run('translation.toggle', { enabled: null })}>{t('跟随节点默认设置')}</button>}
        {admin && <button type="button" disabled={busy} className={action} onClick={configure}>{t('配置节点翻译服务')}</button>}
        {admin && settings.configured && <button type="button" className="qn-button-subtle text-qn-danger" disabled={busy}
          onClick={() => clearing ? void run('translation.clear') : clear(true)}>
          {clearing ? t('确认清除配置、密钥和统计，保留历史译文') : t('清除节点翻译配置')}
        </button>}
      </>}
      {busy && <LoaderCircle size={16} className="animate-spin" />}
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
    {expanded && <div className="mt-1 rounded-lg border border-qn-divider px-3 py-2 text-left">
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
