import { useEffect, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import { t, translateMessage } from '@qn/codex-client'
import { isOpenCodeTranslation, OPENCODE_BASE, OPENCODE_GO_BASE, type TranslationRequest, type TranslationSettings, type TranslationUpdate } from '@qn/protocol'
import { SearchSelect } from '../../components/SearchSelect'
import { Spinner } from '../../components/ui'
import { call } from '../../lib/backend'
import { useTargets } from '../../store/targets'
import { onServerEvt } from '../workspace/serverCall'
import { useSettingsDialog } from './dialogState'
import { Segmented, SettingRow, Switch, TargetPicker, useSettingsTarget } from './fields'

type Action = 'translation.models' | 'translation.test' | 'translation.configure' | 'translation.clear'
const scope = { agent: 'codex' } as const
const width = 'sm:w-[min(58%,24rem)]'
const button = 'qn-button-subtle inline-flex shrink-0 items-center gap-1.5'

function request<M extends Action | 'translation.read'>(targetId: string, method: M, params: TranslationRequest[M]['params']) {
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
  useEffect(() => {
    let revision = 0
    const read = async () => {
      const current = ++revision
      try {
        const next = await request(targetId, 'translation.read', scope)
        if (current === revision) {
          setSettings(next)
          setFailed(false)
        }
      } catch {
        if (current === revision) setFailed(true)
      }
    }
    void read()
    const off = onServerEvt('translation.changed', id => { if (id === targetId) void read() })
    return () => { ++revision; off() }
  }, [targetId, attempt])

  if (failed) return <div role="alert" className="flex items-center gap-2 text-ui text-qn-danger">
    {t('无法读取翻译设置，请检查连接和目标机服务版本。')}
    <button type="button" className="qn-button-subtle" onClick={() => { setFailed(false); retry(attempt + 1) }}>{t('重试')}</button>
  </div>
  if (!settings) return <Spinner label={t('加载中…')} />
  if (!settings.canConfigure) return <p className="text-ui text-qn-muted">{t('请在节点本机或 SSH 连接中配置翻译服务')}</p>
  return <ProfileForm targetId={targetId} settings={settings} onSaved={setSettings} />
}

function ProfileForm({ targetId, settings, onSaved }: {
  targetId: string
  settings: TranslationSettings
  onSaved: (value: TranslationSettings) => void
}) {
  const [edited, setEdited] = useState<TranslationUpdate>()
  const { baseUrl, language, model, replyChinese, enabled } = settings
  const draft = edited ?? { baseUrl, language, model, replyChinese, enabled }
  const [models, setModels] = useState<string[]>()
  const [busy, setBusy] = useState<Action>()
  const [error, setError] = useState('')
  const [result, setResult] = useState('')
  const [confirmClear, setConfirmClear] = useState(false)
  const preset = isOpenCodeTranslation(draft.baseUrl)
  const keepKey = settings.hasKey && (draft.baseUrl === settings.baseUrl || (preset && isOpenCodeTranslation(settings.baseUrl)))
  const change = (patch: Partial<TranslationUpdate>) => {
    if ('baseUrl' in patch || 'apiKey' in patch) setModels(undefined)
    setEdited({ ...draft, ...patch })
    setConfirmClear(false)
    setError('')
    setResult('')
  }
  const run = async (action: Action) => {
    if (busy) return
    setError('')
    setResult('')
    setBusy(action)
    setConfirmClear(false)
    try {
      if (action === 'translation.models') {
        const items = await request(targetId, action, draft)
        if (items.length) setModels(items)
        else setError(t('没有可用模型'))
      } else if (action === 'translation.test') {
        setResult(await request(targetId, action, draft))
      } else {
        const clear = action === 'translation.clear'
        const saved = clear ? await request(targetId, action, scope)
          : await request(targetId, action, { ...scope, ...draft })
        onSaved(saved)
        setEdited(undefined)
        setModels(undefined)
        setResult(clear ? t('已清除翻译配置，历史译文已保留。') : t('翻译设置已保存。'))
      }
    } catch (e) {
      setError(e instanceof Error ? translateMessage(e.message) : t('翻译服务不可用'))
    } finally { setBusy(undefined) }
  }
  const actionButton = (method: Exclude<Action, 'translation.clear'>, label: string) =>
    <button type="button" disabled={!!busy} aria-busy={busy === method}
      className={method === 'translation.configure' ? 'qn-button inline-flex items-center gap-1.5' : button}
      onClick={() => void run(method)}>
      {busy === method && <LoaderCircle aria-hidden size={14} className="animate-spin" />}{label}
    </button>

  return <fieldset className="min-w-0" disabled={!!busy}>
    <SettingRow title={t('自动翻译总开关')} description={t('开启后，节点会把新消息正文发给翻译服务。历史消息和附件不会随请求上传。')}>
      <Switch label={t('自动翻译总开关')} checked={draft.enabled} onChange={enabled => change({ enabled })} />
    </SettingRow>
    <SettingRow title={t('翻译服务')} controlClassName={width}>
      <Segmented ariaLabel={t('翻译服务')} value={preset ? 'preset' : 'custom'} className="w-full"
        options={[{ value: 'preset', label: 'OpenCode' }, { value: 'custom', label: t('自定义接口') }]}
        onChange={value => {
          if ((value === 'preset') === preset) return
          change({ baseUrl: value === 'preset' ? OPENCODE_GO_BASE : '', model: value === 'preset' ? 'deepseek-v4.1-flash' : '', apiKey: undefined })
        }} />
    </SettingRow>
    {preset && <SettingRow title={t('计费方式')} controlClassName={width}>
      <Segmented ariaLabel={t('计费方式')} value={draft.baseUrl} className="w-full"
        options={[{ value: OPENCODE_GO_BASE, label: t('OpenCode Go 订阅') }, { value: OPENCODE_BASE, label: t('按量付费') }]}
        onChange={baseUrl => { if (baseUrl !== draft.baseUrl) change({ baseUrl }) }} />
    </SettingRow>}
    {!preset && <SettingRow title="API Base URL" controlClassName={width}>
      <input className="qn-input" aria-label="API Base URL" value={draft.baseUrl} placeholder="https://…/v1"
        onChange={e => change({ baseUrl: e.target.value, apiKey: undefined })} />
    </SettingRow>}
    <SettingRow title="API Key" description={t('密钥以明文保存在目标机的翻译配置文件中。请使用独立密钥。')} controlClassName={width}>
      <input type="password" autoComplete="new-password" className="qn-input" aria-label="API Key"
        placeholder={keepKey ? t('已配置，留空保留') : t('按服务商要求填写')}
        value={draft.apiKey ?? ''} onChange={e => change({ apiKey: e.target.value || undefined })} />
    </SettingRow>
    <SettingRow title={t('翻译模型')} controlClassName={width}>
      <div className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-2">
        {models ? <SearchSelect defaultOpen label={t('翻译模型')} value={draft.model} disabled={!!busy}
          options={models.map(value => ({ value, label: value }))} onValueChange={model => change({ model })}
          searchLabel={t('搜索模型')} searchPlaceholder={t('搜索模型…')} emptyText={t('没有匹配的模型')}
          contentClassName="min-w-64" /> : <input className="qn-input" aria-label={t('翻译模型')}
          value={draft.model} onChange={e => change({ model: e.target.value })} />}
        {models ? <button type="button" className={button} onClick={() => setModels(undefined)}>{t('手动输入')}</button>
          : actionButton('translation.models', t('获取模型'))}
      </div>
    </SettingRow>
    <SettingRow title={t('目标语言')} controlClassName={width}>
      <input className="qn-input" aria-label={t('目标语言')} value={draft.language} onChange={e => change({ language: e.target.value })} />
    </SettingRow>
    <SettingRow title={t('要求 Agent 用简体中文回复')}>
      <Switch label={t('要求 Agent 用简体中文回复')} checked={draft.replyChinese} onChange={replyChinese => change({ replyChinese })} />
    </SettingRow>
    {edited && <p className="text-ui-sm text-qn-muted">{t('保存后，修改将对使用此目标机的所有设备生效。')}</p>}
    <div className="mt-2 flex flex-wrap items-center justify-end gap-2 border-t border-qn-border pt-4">
      {settings.configured && <button type="button" aria-busy={busy === 'translation.clear'}
        className="qn-button-subtle mr-auto inline-flex items-center gap-1.5 whitespace-normal text-qn-danger"
        onClick={() => confirmClear ? void run('translation.clear') : setConfirmClear(true)}>
        {busy === 'translation.clear' && <LoaderCircle size={14} className="animate-spin" aria-hidden />}
        {confirmClear ? t('确认清除配置、密钥和统计，保留历史译文') : t('清除节点翻译配置')}
      </button>}
      {actionButton('translation.test', t('测试翻译'))}
      {actionButton('translation.configure', t('保存'))}
    </div>
    {error && <p role="alert" className="mt-3 wrap-anywhere text-ui text-qn-danger">{error}</p>}
    {result && <p role="status" className="mt-3 wrap-anywhere whitespace-pre-wrap text-ui text-qn-text">{result}</p>}
  </fieldset>
}
