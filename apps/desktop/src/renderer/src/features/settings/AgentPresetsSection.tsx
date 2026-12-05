import { useEffect, useState } from 'react'
import { Pencil, Trash2 } from 'lucide-react'
import { agentPresetModelAvailable, sessionAccessOptions, t, translateMessage, type AgentPreset } from '@qn/codex-client'
import { AGENTS, agentLabel, sessionKey } from '../../lib/agents'
import { effortLabel } from '../../lib/models'
import { Select } from '../../components/primitives'
import { IconButton, Modal } from '../../components/ui'
import { useCodex } from '../../store/codex'
import { useModels } from '../../store/models'
import { SettingRow } from './fields'
import { agentPrefs } from './settingsModel'
import { useSettings } from './settingsStore'

const NO_PRESETS: readonly AgentPreset[] = []
const USE_DEFAULT = 'default'

export function AgentPresetsSection({ targetId }: { targetId: string }) {
  const settings = useSettings((state) => state.settings)
  const ready = useSettings((state) => state.loaded)
  const saving = useSettings((state) => state.saving)
  const update = useSettings((state) => state.update)
  const available = AGENTS.filter((agent) => agentPrefs(settings, targetId, agent).enabled)
  const presets = settings.agentPresets?.[targetId] ?? NO_PRESETS
  const [edit, setEdit] = useState<AgentPreset>()

  return <section>
    <SettingRow title={t('对话预设')} description={presets.length ? undefined
      : available.length ? t('暂无预设。可把常用的 Agent、模型和访问模式保存为预设。') : t('请先启用至少一个 Agent。')}>
      <button type="button" className="qn-button-subtle" disabled={!ready || saving || !available.length}
        onClick={() => setEdit({ id: globalThis.crypto.randomUUID(), name: '', agent: available[0]!, model: null, effort: null, accessMode: 'default' })}>
        {t('添加预设')}
      </button>
    </SettingRow>
    {!!presets.length && <ul className="space-y-1.5 pb-2">
      {presets.map((preset) => <li key={preset.id} className="flex items-center gap-2 rounded-lg bg-qn-panel px-2 py-1">
        <div className="min-w-0 flex-1">
          <p className="truncate text-ui">{preset.name}</p>
          <p className="truncate text-ui-sm text-qn-muted">{[agentLabel(preset.agent), preset.model, effortLabel(preset.effort),
            sessionAccessOptions(preset.agent).find((option) => option.mode === preset.accessMode)?.label].filter(Boolean).join(' · ')}</p>
        </div>
        <IconButton label={t('编辑预设 {name}', { name: preset.name })} disabled={saving} onClick={() => setEdit(preset)}>
          <Pencil size={14} aria-hidden />
        </IconButton>
        <IconButton label={t('移除预设 {name}', { name: preset.name })} disabled={saving}
          onClick={() => void update({ agentPresets: { [targetId]: presets.filter(({ id }) => id !== preset.id) } })}>
          <Trash2 size={14} aria-hidden />
        </IconButton>
      </li>)}
    </ul>}
    {edit && <PresetEditor targetId={targetId} initial={edit} available={available} onClose={() => setEdit(undefined)}
      onSave={(preset) => {
        const next = presets.some(({ id }) => id === preset.id) ? presets.map((item) => item.id === preset.id ? preset : item) : [...presets, preset]
        void update({ agentPresets: { [targetId]: next } })
        setEdit(undefined)
      }} />}
  </section>
}

function PresetEditor({ targetId, initial, available, onClose, onSave }: {
  targetId: string; initial: AgentPreset; available: AgentPreset['agent'][]; onClose: () => void; onSave: (preset: AgentPreset) => void
}) {
  const [draft, setDraft] = useState(initial)
  const key = sessionKey(targetId, draft.agent)
  const session = useCodex((state) => state.sessions[key])
  const list = useModels((state) => state.lists[key])
  const load = useModels((state) => state.load)
  const [readingModels, setReadingModels] = useState(false)
  const [modelError, setModelError] = useState<string>()
  useEffect(() => {
    if (session?.opened) void load(targetId, draft.agent, session.rpc)
  }, [session?.opened, session?.rpc, load, targetId, draft.agent])
  const models = list?.models ?? []
  const model = models.find((option) => option.model === draft.model)
  const modes = sessionAccessOptions(draft.agent)
  const modelValid = agentPresetModelAvailable(draft, models)
  const canSave = draft.name.trim() && modelValid && available.includes(draft.agent)

  const readModels = async () => {
    setReadingModels(true)
    setModelError(undefined)
    try {
      if (!(await useCodex.getState().ensureOpen(targetId, draft.agent))) {
        setModelError(t('请先连接当前 Agent'))
        return
      }
      const active = useCodex.getState().sessions[key]
      if (active?.opened) await load(targetId, draft.agent, active.rpc, true)
    } finally {
      setReadingModels(false)
    }
  }

  return (
    <Modal title={initial.name ? t('编辑预设') : t('添加预设')} onClose={onClose} width="max-w-md" footer={(
      <div className="flex justify-end gap-2">
        <button type="button" className="qn-button-subtle" onClick={onClose}>{t('取消')}</button>
        <button type="submit" form={`preset-${initial.id}`} className="qn-button" disabled={!canSave}>{t('保存')}</button>
      </div>
    )}>
      <form id={`preset-${initial.id}`} className="space-y-2" onSubmit={(event) => {
        event.preventDefault()
        if (canSave) onSave({ ...draft, name: draft.name.trim() })
      }}>
        <label className="block text-ui">{t('预设名称')}
          <input className="qn-input mt-1 w-full" maxLength={64} value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </label>
        <SettingRow title={t('Agent')}>
          <Select aria-label={t('选择 Agent')} value={draft.agent} disabled={readingModels}
            options={available.map((agent) => ({ label: agentLabel(agent), value: agent }))}
            onValueChange={(value) => {
              const agent = available.find((option) => option === value)
              if (agent) {
                setDraft({ ...draft, agent, model: null, effort: null, accessMode: 'default' })
                setModelError(undefined)
              }
            }} />
        </SettingRow>
        <SettingRow title={t('模型')}>
          <Select aria-label={t('模型')} value={draft.model ? `model:${draft.model}` : USE_DEFAULT}
            options={[{ value: USE_DEFAULT, label: t('Agent 默认模型') }, ...models.map((option) => ({
              value: `model:${option.model}`, label: translateMessage(option.displayName),
            })), ...(draft.model && !model ? [{ value: `model:${draft.model}`, label: draft.model, disabled: true }] : [])]}
            onValueChange={(value) => setDraft({ ...draft, model: value === USE_DEFAULT ? null : value.slice('model:'.length), effort: null })} />
        </SettingRow>
        {(!models.length || !modelValid) && <div className="flex justify-end">
          <button type="button" className="qn-button-subtle" disabled={readingModels || !!list?.loading}
            onClick={() => void readModels()}>{readingModels || list?.loading ? t('正在加载模型…') : t('读取模型列表')}</button>
        </div>}
        {(modelError || list?.error) && <p role="alert" className="text-ui text-qn-danger">{modelError || list?.error}</p>}
        {model?.efforts.length ? <SettingRow title={t('推理强度')}>
          <Select aria-label={t('推理强度')} value={draft.effort ?? USE_DEFAULT}
            options={[{ value: USE_DEFAULT, label: t('模型默认强度') }, ...model.efforts.map(({ value }) => ({ value, label: effortLabel(value) }))]}
            onValueChange={(value) => setDraft({ ...draft, effort: value === USE_DEFAULT ? null : value })} />
        </SettingRow> : null}
        {modes.length > 0 && <SettingRow title={t('访问模式')}>
          <Select aria-label={t('访问模式')} value={draft.accessMode} options={modes.map(({ mode, label }) => ({ value: mode, label }))}
            onValueChange={(value) => {
              const mode = modes.find((option) => option.mode === value)?.mode
              if (mode) setDraft({ ...draft, accessMode: mode })
            }} />
        </SettingRow>}
        {!modelValid && <p role="alert" className="text-ui text-qn-danger">{t('此目标没有预设中的模型或推理强度')}</p>}
      </form>
    </Modal>
  )
}
