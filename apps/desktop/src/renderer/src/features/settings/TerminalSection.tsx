import { useEffect } from 'react'
import { AGENT_CAPABILITIES, agentConversationMode } from '@qn/protocol'
import { preferredTerminalView, t } from '@qn/codex-client'
import type { AgentPrefs, SettingsAgentKind } from '../../../../shared/backendApi'
import { Checkbox } from '../../components/ui'
import { targetDisplayName } from '../../components/targetName'
import { useTargets } from '../../store/targets'
import { resolveTerminalGpuAcceleration } from '../terminal/terminalGpu'
import { SETTINGS_AGENT_INFO, TERMINAL_GPU_OPTIONS, agentPrefs, isTerminalGpuAcceleration, settingText, terminalGpuDescription } from './settingsModel'
import { useSettings } from './settingsStore'
import { Segmented, SettingRow, Switch, TargetPicker, useSettingsTarget } from './fields'
import { TerminalShortcutsSetting } from './TerminalShortcutsSetting'
import { terminalPrewarmEnabled } from '../../../../shared/terminalPrewarm'
import { TERMINAL_HIBERNATE_MINUTES, terminalHibernateMinutes } from '../../../../shared/terminalHibernate'

// 终端设置：全局的 GPU 渲染档位与快捷键栏，以及目标级的「在终端中打开」、终端预热与空闲休眠。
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

  const gpu = resolveTerminalGpuAcceleration(settings.general.terminalGpuAcceleration)
  const showTargetRows = visible('terminalMode') || visible('terminalView') || visible('terminalPrewarm') || visible('terminalHibernate')

  return (
    <div>
      {/* GPU 加速对所有目标生效，放在目标选择器之上，避免误以为按目标保存。 */}
      {visible('terminalGpuAcceleration') && (
        <SettingRow title={settingText('terminalGpuAcceleration').title} description={terminalGpuDescription(gpu)} controlClassName="sm:w-auto">
          <Segmented
            ariaLabel={settingText('terminalGpuAcceleration').title}
            value={gpu}
            options={TERMINAL_GPU_OPTIONS}
            onChange={(value) => {
              if (isTerminalGpuAcceleration(value)) void update({ general: { terminalGpuAcceleration: value } })
            }}
          />
        </SettingRow>
      )}
      {visible('terminalShortcuts') && <TerminalShortcutsSetting />}
      {showTargetRows && <div className="py-3"><TargetPicker targets={targets} value={target?.id} onChange={select} /></div>}
      {!showTargetRows ? null : target ? (
        <div>
          {visible('terminalMode') && (
            <SettingRow {...settingText('terminalMode')}>
              <div
                className="flex flex-wrap gap-x-4 gap-y-2 sm:justify-end"
                role="group"
                aria-label={t('{target}在终端中打开的 Agent', { target: targetDisplayName(target) })}
              >
                {SETTINGS_AGENT_INFO.filter((info) => AGENT_CAPABILITIES[info.id].terminalMode && !AGENT_CAPABILITIES[info.id].terminalChat).map((info) => {
                  const prefs = agentPrefs(settings, target.id, info.id)
                  // 没有结构化对话的 Agent 固定在终端运行。
                  const terminalOnly = !AGENT_CAPABILITIES[info.id].chat
                  return (
                    <Checkbox key={info.id} checked={terminalOnly || agentConversationMode(info.id, prefs.conversationMode) === 'terminal'}
                      disabled={!settingsLoaded || !prefs.enabled || terminalOnly}
                      onChange={(value) => patchAgent(target.id, info.id, { conversationMode: value ? 'terminal' : 'chat' })}>
                      {info.label}
                      {terminalOnly && <span className="ml-1 text-qn-muted">{t('（仅终端）')}</span>}
                    </Checkbox>
                  )
                })}
              </div>
            </SettingRow>
          )}
          {visible('terminalView') && AGENT_CAPABILITIES.claude.terminalChat && (
            <SettingRow {...settingText('terminalView')} controlClassName="sm:w-auto">
              <Segmented
                ariaLabel={settingText('terminalView').title}
                value={preferredTerminalView('claude', agentPrefs(settings, target.id, 'claude').terminalView)}
                options={[
                  { value: 'terminal', label: t('终端'), disabled: !settingsLoaded },
                  { value: 'chat', label: t('终端聊天'), disabled: !settingsLoaded },
                  { value: 'sdk', label: 'SDK', disabled: !settingsLoaded || !AGENT_CAPABILITIES.claude.sdkChat },
                ]}
                onChange={(value) => patchAgent(target.id, 'claude', { terminalView: value === 'sdk' || value === 'chat' ? value : 'terminal' })}
              />
            </SettingRow>
          )}
          {visible('terminalPrewarm') && (
            <SettingRow {...settingText('terminalPrewarm')} controlClassName="sm:w-auto">
              <Switch label={settingText('terminalPrewarm').title}
                checked={terminalPrewarmEnabled(settings.terminalPrewarm, target.id)} disabled={!settingsLoaded}
                onChange={(enabled) => void update({ terminalPrewarm: { [target.id]: enabled } })} />
            </SettingRow>
          )}
          {visible('terminalHibernate') && (
            <SettingRow {...settingText('terminalHibernate')} controlClassName="sm:w-auto">
              <Segmented
                ariaLabel={settingText('terminalHibernate').title}
                value={terminalHibernateMinutes(settings, target.id)}
                options={TERMINAL_HIBERNATE_MINUTES.map((minutes) => ({
                  value: minutes,
                  label: minutes === 0 ? t('不休眠') : t('{n} 分钟', { n: minutes }),
                  disabled: !settingsLoaded,
                }))}
                onChange={(minutes) => void update({ terminalHibernate: { [target.id]: minutes } })}
              />
            </SettingRow>
          )}
        </div>
      ) : (
        <p className="text-ui-sm text-qn-muted">{t('正在读取目标列表…')}</p>
      )}
    </div>
  )
}
