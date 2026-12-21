import { useState } from 'react'
import { readUpdateChecks, saveUpdateCheck, t, updateIntervalOptions } from '@qn/codex-client'
import { ErrorNote } from '../../components/ui'
import { checkForAppUpdates } from '../updates/AppUpdateDialog'
import { isWebWorkbench } from '../../lib/webWorkbench'
import { Segmented, SettingRow, Switch } from './fields'
import { settingText } from './settingsModel'

/** 「关于」分类里的软件更新设置：手动检查与自动检查开关。 */
export function UpdateSettings({ visible }: { visible: (id: string) => boolean }) {
  const [checks, setChecks] = useState(readUpdateChecks)
  const [error, setError] = useState<string | null>(null)
  const change = (...args: Parameters<typeof saveUpdateCheck>) => {
    const saved = saveUpdateCheck(...args)
    if (saved) setChecks(readUpdateChecks())
    setError(saved ? null : t('无法保存更新检查设置，请重试。'))
  }

  if (isWebWorkbench()) return null
  if (window.qn?.platform !== 'win32') {
    if (!['softwareUpdate', 'startup', 'periodic', 'intervalDays'].some(visible)) return null
    return (
      <SettingRow title={settingText('softwareUpdate').title} description={t('目前仅 Windows 安装版支持在桌面端检查更新。')}>{null}</SettingRow>
    )
  }

  return (
    <>
      {visible('softwareUpdate') && (
        <SettingRow {...settingText('softwareUpdate')} controlClassName="sm:w-auto">
          {window.qn.updates && (
            <button type="button" className="qn-button-subtle" onClick={checkForAppUpdates}>{t('检查更新')}</button>
          )}
        </SettingRow>
      )}
      {(['startup', 'periodic'] as const).map((kind) => {
        if (!visible(kind)) return null
        const item = settingText(kind)
        return (
          <SettingRow key={kind} title={item.title} description={item.description} controlClassName="sm:w-auto">
            <Switch label={item.title} checked={checks[kind]} onChange={(value) => change(kind, value)} />
          </SettingRow>
        )
      })}
      {visible('intervalDays') && (
        <SettingRow {...settingText('intervalDays')} controlClassName="sm:w-auto">
          <Segmented ariaLabel={settingText('intervalDays').title} value={checks.intervalDays}
            options={updateIntervalOptions().map((option) => ({ ...option, disabled: !checks.periodic }))}
            onChange={(value) => change('intervalDays', value)} />
        </SettingRow>
      )}
      <ErrorNote message={error} />
    </>
  )
}
