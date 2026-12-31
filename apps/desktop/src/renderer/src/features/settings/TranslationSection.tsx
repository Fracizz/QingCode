import { useEffect, useRef, useState, type InputHTMLAttributes, type KeyboardEvent } from 'react'
import { LoaderCircle } from 'lucide-react'
import { agentLabel, formatContextWindowTokens, t, translateMessage } from '@qn/codex-client'
import { AUTO_TRANSLATION_LANGUAGE, isOpenCodeTranslation, OPENCODE_BASE, OPENCODE_GO_BASE, type TranslationRequest, type TranslationSettings, type TranslationUpdate } from '@qn/protocol'
import { AgentIcon } from '../../components/AgentIcon'
import { SearchSelect } from '../../components/SearchSelect'
import { translationLanguageLabel } from '../../components/Translation'
import { Select } from '../../components/primitives'
import { Spinner } from '../../components/ui'
import { call } from '../../lib/backend'
import { useTargets } from '../../store/targets'
import { onServerEvt } from '../workspace/serverCall'
import { SETTINGS_AGENTS } from './settingsModel'
import { useSettingsDialog } from './dialogState'
import { Segmented, SettingRow, Switch, TargetPicker, useSettingsTarget } from './fields'

type Action = 'translation.models' | 'translation.test' | 'translation.clear'
const scope = { agent: 'codex' } as const
const width = 'sm:w-[min(58%,24rem)]'
const button = 'qn-button-subtle inline-flex shrink-0 items-center gap-1.5'
const inputClass = 'qn-input qn-translation-input'

function request<M extends Action | 'translation.read' | 'translation.configure'>(targetId: string, method: M, params: TranslationRequest[M]['params']) {
  return call('server.req', { targetId, method, params }) as Promise<TranslationRequest[M]['result']>
}

export function TranslationSection({ onConnectTarget }: { onConnectTarget?: (id: string) => void }) {
  const initial = useSettingsDialog(state => state.targetId)
  const { targets, target, select } = useSettingsTarget(initial)
  const ready = useTargets(state => target && state.states[target.id]?.state === 'ready')
  const loaded = useTargets(state => state.loaded)
  const load = useTargets(state => state.load)
  useEffect(() => { if (!loaded) void load() }, [loaded, load])

  return <div className="space-y-3">
    <TargetPicker targets={targets} value={target?.id} onChange={select}>
      {target && !ready && onConnectTarget && <button type="button" className="qn-button-subtle"
        onClick={() => onConnectTarget(target.id)}>{t('连接')}</button>}
    </TargetPicker>
    {target && ready ? <TranslationProfile key={target.id} targetId={target.id} />
      : <p className="text-ui text-qn-muted">{t('连接目标机后即可配置翻译服务。')}</p>}
  </div>
}

function TranslationProfile({ targetId }: { targetId: string }) {
  const [settings, setSettings] = useState<TranslationSettings>()
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const revision = useRef(0)
  useEffect(() => {
    const read = async () => {
      const current = ++revision.current
      try {
        const next = await request(targetId, 'translation.read', scope)
        if (current === revision.current) {
          setSettings(next)
          setFailed(false)
        }
      } catch {
        if (current === revision.current) setFailed(true)
      }
    }
    void read()
    const off = onServerEvt('translation.changed', id => { if (id === targetId) void read() })
    return () => { ++revision.current; off() }
  }, [targetId, attempt])

  if (failed) return <div role="alert" className="flex items-center gap-2 text-ui text-qn-danger">
    {t('无法读取翻译设置，请检查连接和目标机服务版本。')}
    <button type="button" className="qn-button-subtle" onClick={() => { setFailed(false); retry(attempt + 1) }}>{t('重试')}</button>
  </div>
  if (!settings) return <Spinner label={t('加载中…')} />
  if (!settings.canConfigure) return <p className="text-ui text-qn-muted">{t('请在节点本机或 SSH 连接中配置翻译服务')}</p>
  return <ProfileForm targetId={targetId} settings={settings} onSaved={value => {
    ++revision.current
    setSettings(value)
  }} />
}

function TranslationUsageRow({ tokens }: Pick<TranslationSettings, 'tokens'>) {
  const usage = Number.isFinite(tokens)
    ? `${formatContextWindowTokens(tokens).replace(/ K$/, ' k')} tokens`
    : t('暂无用量数据')
  return <SettingRow title={t('累计翻译用量')} controlClassName={width}
    description={t('统计本节点翻译服务返回的 token 数，包含测试翻译。')}>
    <div className="min-w-0 wrap-anywhere text-ui font-medium tabular-nums text-qn-text sm:text-right">
      {usage}
    </div>
  </SettingRow>
}

function retainsKey(draft: TranslationUpdate, settings: TranslationSettings) {
  const baseUrl = draft.baseUrl.trim().replace(/\/+$/, '')
  return settings.hasKey && (baseUrl === settings.baseUrl ||
    (isOpenCodeTranslation(baseUrl) && isOpenCodeTranslation(settings.baseUrl)))
}

function canApply(draft: TranslationUpdate, settings: TranslationSettings) {
  try {
    const baseUrl = draft.baseUrl.trim().replace(/\/+$/, '')
    const url = new URL(baseUrl)
    return ['http:', 'https:'].includes(url.protocol) && !url.search && !url.hash && !url.username && !url.password &&
      !!draft.model.trim() && !!draft.language.trim() && draft.replyLanguage?.trim() !== '' &&
      (!isOpenCodeTranslation(baseUrl) || !!draft.apiKey?.trim() || retainsKey(draft, settings))
  } catch { return false }
}

function LanguageField({ label, customLabel, value, languages, custom, disabled, onCustom, onChange, commit }: {
  label: string
  customLabel: string
  value: string
  languages: string[]
  /** Undefined until the user picks an option, so a saved custom language opens its input. */
  custom?: boolean
  disabled: boolean
  onCustom: (custom: boolean) => void
  onChange: (language: string, apply?: boolean) => void
  commit: Pick<InputHTMLAttributes<HTMLInputElement>, 'onBlur' | 'onKeyDown'>
}) {
  const showCustom = custom ?? !languages.includes(value)
  return <div className="grid w-full gap-2">
    <Select aria-label={label} value={showCustom ? 'custom' : value} disabled={disabled}
      options={[
        ...languages.map(value => ({ value, label: translationLanguageLabel(value) })),
        { value: 'custom', label: t('其他语言') },
      ]} onValueChange={value => {
        onCustom(value === 'custom')
        onChange(value === 'custom' ? '' : value)
      }} />
    {showCustom && <input className={inputClass} aria-label={customLabel}
      value={value} maxLength={48} {...commit} onChange={e => onChange(e.target.value, false)} />}
  </div>
}

function ProfileForm({ targetId, settings, onSaved }: {
  targetId: string
  settings: TranslationSettings
  onSaved: (value: TranslationSettings) => void
}) {
  const [edited, setEdited] = useState<TranslationUpdate>()
  const editedRef = useRef<TranslationUpdate | undefined>(undefined)
  const submitted = useRef<TranslationUpdate | undefined>(undefined)
  const writes = useRef(Promise.resolve())
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState('')
  const [customLanguage, setCustomLanguage] = useState<{ outgoing?: boolean; reply?: boolean }>({})
  const { baseUrl, language, model, enabled, translateReplies, replyMode, replyLanguage, enabledAgents, keepTitleLanguage = true } = settings
  const draft = edited ?? { baseUrl, language, model, enabled, translateReplies, replyMode, replyLanguage, enabledAgents, keepTitleLanguage }
  const [models, setModels] = useState<string[]>()
  const [busy, setBusy] = useState<Action>()
  const [error, setError] = useState('')
  const [result, setResult] = useState('')
  const [confirmClear, setConfirmClear] = useState(false)
  const preset = isOpenCodeTranslation(draft.baseUrl)
  const languages = settings.supportsAutomaticLanguage
    ? [AUTO_TRANSLATION_LANGUAGE, 'English', 'Simplified Chinese'] : ['English', 'Simplified Chinese']
  const keepKey = retainsKey(draft, settings)
  const apply = (next = editedRef.current) => {
    if (!next || submitted.current === next || !canApply(next, settings)) return
    submitted.current = next
    setApplying(true)
    setApplyError('')
    writes.current = writes.current.then(async () => {
      if (submitted.current !== next) return
      try {
        const saved = await request(targetId, 'translation.configure', { ...scope, ...next })
        onSaved(saved)
        if (editedRef.current === next) {
          editedRef.current = undefined
          setEdited(undefined)
          setResult(t('翻译设置已生效。'))
        }
      } catch (e) {
        if (editedRef.current === next) setApplyError(e instanceof Error ? translateMessage(e.message) : t('翻译服务不可用'))
      } finally {
        if (submitted.current === next) {
          submitted.current = undefined
          setApplying(false)
        }
      }
    })
  }
  const change = (patch: Partial<TranslationUpdate>, applyNow = true) => {
    if ('baseUrl' in patch || 'apiKey' in patch) setModels(undefined)
    const next = { ...(editedRef.current ?? draft), ...patch }
    editedRef.current = next
    setEdited(next)
    setConfirmClear(false)
    setError('')
    setApplyError('')
    setResult('')
    if (applyNow) apply(next)
  }
  const commitInput = {
    onBlur: () => apply(),
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
    },
  }
  const run = async (action: Action) => {
    if (busy) return
    setError('')
    setResult('')
    setBusy(action)
    setConfirmClear(false)
    try {
      await writes.current
      if (action === 'translation.models') {
        const items = await request(targetId, action, draft)
        if (items.length) setModels(items)
        else setError(t('没有可用模型'))
      } else if (action === 'translation.test') {
        const translation = await request(targetId, action, draft)
        setResult(t('测试翻译成功\n{translation}', { translation }))
      } else {
        const saved = await request(targetId, action, scope)
        onSaved(saved)
        editedRef.current = undefined
        setEdited(undefined)
        setApplyError('')
        setCustomLanguage({})
        setModels(undefined)
        setResult(t('已清除翻译配置，历史译文已保留。'))
      }
    } catch (e) {
      setError(e instanceof Error ? translateMessage(e.message) : t('翻译服务不可用'))
    } finally { setBusy(undefined) }
  }
  const actionButton = (method: Exclude<Action, 'translation.clear'>, label: string) =>
    <button type="button" disabled={!!busy} aria-busy={busy === method}
      className={button}
      onClick={() => void run(method)}>
      {busy === method && <LoaderCircle aria-hidden size={14} className="animate-spin" />}{label}
    </button>

  return <fieldset className="min-w-0" disabled={!!busy}>
    {settings.broken && <p role="alert" className="mb-3 wrap-anywhere text-ui text-qn-danger">
      {t('节点翻译配置损坏，请重新配置')}
    </p>}
    <SettingRow title={t('消息翻译总开关')} description={t('节点仅向翻译服务发送待翻译的内容，不附带对话历史或附件。')}>
      <Switch label={t('消息翻译总开关')} checked={draft.enabled} onChange={enabled => change({ enabled })} />
    </SettingRow>
    <SettingRow title={t('适用智能体')} controlClassName={width}
      description={t('关闭某个智能体后，它的发送和回复都不再翻译。')}>
      {draft.enabledAgents ? <div role="group" aria-label={t('适用智能体')} className="@container w-full">
        <div className="grid gap-3 @min-[22rem]:grid-cols-3">
          {SETTINGS_AGENTS.map(agent => (
            <div key={agent} className="flex items-center justify-between gap-2 @min-[22rem]:justify-end">
              <span className="inline-flex items-center gap-1.5 text-ui text-qn-text">
                <AgentIcon agent={agent} size={15} />{agentLabel(agent)}
              </span>
              <Switch label={t('{agent} 消息翻译', { agent: agentLabel(agent) })} checked={draft.enabledAgents?.includes(agent) === true}
                onChange={checked => change({
                  enabledAgents: SETTINGS_AGENTS.filter(kind => kind === agent ? checked : draft.enabledAgents?.includes(kind)),
                })} />
            </div>
          ))}
        </div>
      </div> : <span className="text-ui-sm text-qn-muted">{t('更新目标机服务后可按智能体配置翻译。')}</span>}
    </SettingRow>
    <SettingRow title={t('标题保持原语言')} description={t('新对话的首条消息经过翻译时，自动标题会译回原文语言。手动命名不受影响。')}>
      <Switch label={t('标题保持原语言')} checked={draft.keepTitleLanguage !== false} onChange={keepTitleLanguage => change({ keepTitleLanguage })} />
    </SettingRow>
    <SettingRow title={t('翻译智能体回复')} description={t('回复显示译文，可随时切回原文。两种方式下，智能体提问和选项都会自动翻译。')}>
      <Switch label={t('翻译智能体回复')} checked={draft.translateReplies === true} onChange={translateReplies => change({ translateReplies })} />
    </SettingRow>
    {draft.translateReplies && <SettingRow title={t('回复翻译方式')} controlClassName={width}
      description={draft.replyMode === 'manual'
        ? t('默认显示原文。点击回复下方的翻译按钮，仅翻译这一条。')
        : t('每次回复完成后自动翻译，默认显示译文。')}>
      {draft.replyMode ? <Segmented ariaLabel={t('回复翻译方式')} value={draft.replyMode} className="w-full"
        options={[{ value: 'manual', label: t('手动') }, { value: 'auto', label: t('自动') }]}
        onChange={value => change({ replyMode: value === 'manual' ? 'manual' : 'auto' })} />
        : <span className="text-ui-sm text-qn-muted">{t('更新目标机服务后可选择手动翻译。')}</span>}
    </SettingRow>}
    {draft.translateReplies && <SettingRow title={t('回复目标语言')} controlClassName={width}>
      {draft.replyLanguage === undefined ? <span className="text-ui-sm text-qn-muted">{t('更新目标机服务后可选择回复语言。')}</span>
        : <LanguageField label={t('回复目标语言')} customLabel={t('自定义回复语言')} value={draft.replyLanguage}
          languages={['Simplified Chinese', 'English']} custom={customLanguage.reply} disabled={!!busy} commit={commitInput}
          onCustom={reply => setCustomLanguage(value => ({ ...value, reply }))}
          onChange={(replyLanguage, applyNow) => change({ replyLanguage }, applyNow)} />}
    </SettingRow>}
    <SettingRow title={t('翻译服务')} controlClassName={width}>
      <Segmented ariaLabel={t('翻译服务')} value={preset ? 'preset' : 'custom'} className="w-full"
        options={[{ value: 'preset', label: 'OpenCode' }, { value: 'custom', label: t('自定义接口') }]}
        onChange={value => {
          if ((value === 'preset') === preset) return
          change({ baseUrl: value === 'preset' ? OPENCODE_GO_BASE : '', model: '', apiKey: undefined })
        }} />
    </SettingRow>
    {preset && <SettingRow title={t('计费方式')} controlClassName={width}>
      <Segmented ariaLabel={t('计费方式')} value={draft.baseUrl} className="w-full"
        options={[{ value: OPENCODE_GO_BASE, label: t('OpenCode Go 订阅') }, { value: OPENCODE_BASE, label: t('按量付费') }]}
        onChange={baseUrl => { if (baseUrl !== draft.baseUrl) change({ baseUrl }) }} />
    </SettingRow>}
    <TranslationUsageRow tokens={settings.tokens} />
    {!preset && <SettingRow title="API Base URL" controlClassName={width}>
      <input className={inputClass} aria-label="API Base URL" value={draft.baseUrl} placeholder="https://…/v1"
        {...commitInput} onChange={e => change({ baseUrl: e.target.value, apiKey: undefined }, false)} />
    </SettingRow>}
    <SettingRow title="API Key" description={t('密钥以明文保存在目标机的翻译配置文件中。请使用独立密钥。')} controlClassName={width}>
      <input type="password" autoComplete="new-password" className={inputClass} aria-label="API Key"
        placeholder={keepKey ? t('已配置，留空保留') : t('按服务商要求填写')}
        value={draft.apiKey ?? ''} {...commitInput} onChange={e => change({ apiKey: e.target.value || undefined }, false)} />
    </SettingRow>
    <SettingRow title={t('翻译模型')} controlClassName={width}>
      <div className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-2">
        {models ? <SearchSelect defaultOpen label={t('翻译模型')} value={draft.model} disabled={!!busy}
          options={models.map(value => ({ value, label: value }))} onValueChange={model => change({ model })}
          searchLabel={t('搜索模型')} searchPlaceholder={t('搜索模型…')} emptyText={t('没有匹配的模型')}
          contentClassName="min-w-64" /> : <input className={inputClass} aria-label={t('翻译模型')}
          value={draft.model} {...commitInput} onChange={e => change({ model: e.target.value }, false)} />}
        {models ? <button type="button" className={button} onClick={() => setModels(undefined)}>{t('手动输入')}</button>
          : actionButton('translation.models', t('获取模型'))}
      </div>
    </SettingRow>
    <SettingRow title={t('目标语言')} controlClassName={width}
      description={!settings.supportsAutomaticLanguage ? t('更新目标机服务后可使用自动中英互译。')
        : draft.language === AUTO_TRANSLATION_LANGUAGE ? t('发送时，中文译成英语，英语译成简体中文。') : undefined}>
      <LanguageField label={t('目标语言')} customLabel={t('其他语言')} value={draft.language}
        languages={languages} custom={customLanguage.outgoing} disabled={!!busy} commit={commitInput}
        onCustom={outgoing => setCustomLanguage(value => ({ ...value, outgoing }))}
        onChange={(language, applyNow) => change({ language }, applyNow)} />
    </SettingRow>
    {edited && !canApply(edited, settings) && <p className="text-ui-sm text-qn-muted">{t('填写完整的翻译配置后自动生效。')}</p>}
    <div className="mt-2 flex flex-wrap items-center justify-end gap-2 border-t border-qn-border pt-4">
      {(settings.configured || settings.broken || settings.requests > 0) && <button type="button" aria-busy={busy === 'translation.clear'}
        className="qn-button-subtle mr-auto inline-flex items-center gap-1.5 whitespace-normal text-qn-danger"
        onClick={() => confirmClear ? void run('translation.clear') : setConfirmClear(true)}>
        {busy === 'translation.clear' && <LoaderCircle size={14} className="animate-spin" aria-hidden />}
        {confirmClear ? t('确认清除配置、密钥和统计，保留历史译文') : t('清除节点翻译配置')}
      </button>}
      {actionButton('translation.test', t('测试翻译'))}
    </div>
    {error && <p role="alert" className="mt-3 wrap-anywhere text-ui text-qn-danger">{error}</p>}
    {applyError && <div className="mt-3 flex items-center gap-2 text-ui text-qn-danger">
      <span role="alert" className="min-w-0 wrap-anywhere">{applyError}</span>
      <button type="button" className="qn-button-subtle shrink-0" onClick={() => apply()}>{t('重试')}</button>
    </div>}
    {(applying || result) && <p role="status" className="mt-3 wrap-anywhere whitespace-pre-wrap text-ui text-qn-text">
      {applying ? t('正在应用翻译设置…') : result}
    </p>}
  </fieldset>
}
