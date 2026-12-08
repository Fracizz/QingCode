import { useEffect } from 'react'
import { AGENT_CAPABILITIES, agentConversationMode } from '@qn/protocol'
import { t } from '@qn/codex-client'
import type { AgentPrefs, SettingsAgentKind } from '../../../../shared/backendApi'
import { Checkbox } from '../../components/ui'
import { targetDisplayName } from '../../components/targetName'
import { useTargets } from '../../store/targets'
import { SETTINGS_AGENT_INFO, agentPrefs, settingText } from './settingsModel'
import { useSettings } from './settingsStore'
import { SettingRow, TargetPicker, useSettingsTarget } from './fields'

// 终端相关的目标级设置：哪些 Agent 新建对话时在终端里打开、是否在后台预热终端。
// 字体与字号仍在「外观」里与其他区域统一调整。
export function TerminalSection({ visible }: { visible: (itemId: string) => boolean }) {
  const settings = useSettings((state) => state.settings)
  const settingsLoaded = useSettings((state) => state.loaded)
  const update = useSettings((state) => state.update)
  const { targets, target, select } = useSettingsTarget()
  const loaded = useTargets((store) => store.loaded)
  const load = useTargets((store) => store.load)

  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  const patchAgent = (targetId: string, agent: SettingsAgentKind, prefs: Partial<AgentPrefs>) => {
    const entry = { [agent]: prefs } as Partial<Record<SettingsAgentKind, Partial<AgentPrefs>>>
    void update({ agents: { [targetId]: entry } })
  }

  return (
    <div className="space-y-3">
      <TargetPicker targets={targets} value={target?.id} onChange={select} />
      {target ? (
        <div>
          {visible('terminalMode') && (
            <SettingRow {...settingText('terminalMode')}>
              <div
                className="flex flex-wrap gap-x-4 gap-y-2"
                role="group"
                aria-label={t('{target}在终端中打开的 Agent', { target: targetDisplayName(target) })}
              >
                {SETTINGS_AGENT_INFO.filter((info) => AGENT_CAPABILITIES[info.id].terminalMode).map((info) => {
                  const prefs = agentPrefs(settings, target.id, info.id)
                  return (
                    <Checkbox key={info.id} checked={agentConversationMode(info.id, prefs.conversationMode) === 'terminal'} disabled={!settingsLoaded || !prefs.enabled}
                      onChange={(value) => patchAgent(target.id, info.id, { conversationMode: value ? 'terminal' : 'chat' })}>
                      {info.label}
                    </Checkbox>
                  )
                })}
              </div>
            </SettingRow>
          )}
          {visible('terminalPrewarm') && (
            <SettingRow {...settingText('terminalPrewarm')}>
              <Checkbox checked={settings.terminalPrewarm?.[target.id] === true} disabled={!settingsLoaded}
                onChange={(enabled) => void update({ terminalPrewarm: { [target.id]: enabled } })}>
                {t('开启')}
              </Checkbox>
            </SettingRow>
          )}
        </div>
      ) : (
        <p className="text-ui-sm text-qn-muted">{t('正在读取目标列表…')}</p>
      )}
    </div>
  )
}
