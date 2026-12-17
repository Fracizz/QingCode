import { useState } from 'react'
import { readUpdateChecks, saveUpdateCheck, t, updateIntervalOptions } from '@qn/codex-client'
import { ErrorNote } from '../../components/ui'
import { Segmented, SettingRow, Switch } from './fields'
import { settingText } from './settingsModel'

export function TelemetrySection({ visible }: { visible: (id: string) => boolean }) {
  const [checks, setChecks] = useState(readUpdateChecks)
  const [error, setError] = useState<string | null>(null)
  const change = (...args: Parameters<typeof saveUpdateCheck>) => {
    const saved = saveUpdateCheck(...args)
    if (saved) setChecks(readUpdateChecks())
    setError(saved ? null : t('无法保存更新检查设置，请重试。'))
  }

  if (window.qn?.platform !== 'win32') {
    return <p className="text-ui text-qn-muted">{t('目前仅 Windows 安装版支持在桌面端检查更新。')}</p>
  }

  return (
    <div>
      <p className="mb-2 text-ui-sm leading-5 text-qn-muted">
        {t('检查时会从 GitHub 和 Gitee 获取版本信息，在本机比较版本。发现新版本后，由你决定是否下载和安装。')}
      </p>
      {(['startup', 'periodic'] as const).map((kind) => {
        if (!visible(kind)) return null
        const item = settingText(kind)
        return (
          <SettingRow key={kind} title={item.title} description={item.description} controlClassName="flex sm:w-auto">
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
      <p className="mt-3 text-ui-sm text-qn-muted">{t('关闭两项后，仍可在「关于」中手动检查更新。')}</p>
      <ErrorNote message={error} />
    </div>
  )
}
