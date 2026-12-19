import { useState } from 'react'
import {
  GLOBAL_ACCESS_AGENTS, accessOptions, isGlobalAccessMode, t, type GlobalAccessAgent,
} from '@qn/codex-client'
import { Select } from '../../components/primitives'
import { Modal } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { AccessModeIcon } from '../access/accessIcons'
import { SettingRow } from './fields'
import { settingText } from './settingsModel'
import { useSettings } from './settingsStore'

/** 各 Agent 的默认权限档位；改为完全访问前需二次确认。 */
export function DefaultPermissionsSetting() {
  const general = useSettings((state) => state.settings.general)
  const update = useSettings((state) => state.update)
  const [confirmFullAccess, setConfirmFullAccess] = useState<GlobalAccessAgent | null>(null)

  return (
    <>
      <SettingRow {...settingText('globalAccessModes')}>
        <div className="w-full space-y-2">
          {GLOBAL_ACCESS_AGENTS.map((agent) => (
            <div key={agent} className="grid grid-cols-[3.75rem_minmax(0,1fr)] items-center gap-2">
              <span className="text-qn-muted">{agentLabel(agent)}</span>
              <Select
                aria-label={t('{agent} 默认权限', { agent: agentLabel(agent) })}
                value={general.globalAccessModes[agent]}
                options={accessOptions[agent].map(({ mode, label, hint }) => ({
                  value: mode, label, icon: <AccessModeIcon mode={mode} />, description: hint,
                }))}
                onValueChange={(value) => {
                  if (!isGlobalAccessMode(value) || value === general.globalAccessModes[agent]) return
                  if (value === 'fullAccess') setConfirmFullAccess(agent)
                  else void update({ general: { globalAccessModes: { [agent]: value } } })
                }}
              />
            </div>
          ))}
          <p className="text-ui-sm text-qn-muted">{t('Pi 不经审批直接执行工具。')}</p>
        </div>
      </SettingRow>

      {confirmFullAccess && (
        <Modal
          title={t('将 {agent} 的默认权限设为完全访问？', { agent: agentLabel(confirmFullAccess) })}
          description={t('此设置作用于桌面和手机上继承默认权限的 {agent} 对话。', { agent: agentLabel(confirmFullAccess) })}
          onClose={() => setConfirmFullAccess(null)}
          width="max-w-md"
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmFullAccess(null)}>{t('取消')}</button>
              <button
                type="button"
                className="qn-button bg-qn-danger-button text-qn-danger-button-text enabled:hover:bg-qn-danger-button-active enabled:active:bg-qn-danger-button-active"
                onClick={() => {
                  setConfirmFullAccess(null)
                  void update({ general: { globalAccessModes: { [confirmFullAccess]: 'fullAccess' } } })
                }}
              >{t('启用')}</button>
            </div>
          )}
        >
          {accessOptions[confirmFullAccess].find((option) => option.mode === 'fullAccess')?.warning}
        </Modal>
      )}
    </>
  )
}
