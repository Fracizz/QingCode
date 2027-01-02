import { useState } from 'react'
import {
  alternateSendMode, DEFAULT_LATER_PRESETS, laterPresetLabel, readLocalePreference, saveLocalePreference, t, type LocalePreference,
} from '@qn/codex-client'
import { LaterPresetsEditor } from '../../components/LaterPresetsEditor'
import { Select } from '../../components/primitives'
import { AUTO_ARCHIVE_DAYS, isAutoArchiveDays, isSettingsSendKey } from '../../../../shared/backendApi'
import { useFiles } from '../files/filesStore'
import { ComposerShortcutsSetting } from './ComposerShortcutsSetting'
import { RUNNING_SEND_SETTING_OPTIONS, useRunningSend } from './runningSend'
import { useSettings } from './settingsStore'
import {
  LANGUAGE_TITLE,
  SEND_KEY_BINDINGS,
  SEND_KEY_OPTIONS,
  settingText,
} from './settingsModel'
import { Segmented, SettingRow, SettingsDisclosure, SettingsGroup, Switch } from './fields'

const archiveOptions = AUTO_ARCHIVE_DAYS.map((days) => ({
  value: String(days),
  label: days === 0 ? t('永不') : days === 1 ? t('1 天') : t('{days} 天', { days }),
}))

// 语言名称始终用本语言书写，看不懂当前界面语言也能选回来。
const languageOptions: Array<{ value: LocalePreference; label: string }> = [
  { value: 'system', label: t('跟随系统') },
  { value: 'zh', label: '中文' }, // i18n-ignore: 语言名称用本语言书写
  { value: 'en', label: 'English' },
]

const runningSendHints = {
  queue: t('当前回复结束后，再发送新消息。'),
  steer: t('尝试把新消息补充到当前一轮。无法引导时，消息会直接发送或排队。'),
  interrupt: t('先停止当前回复，再发送新消息。'),
}

export function GeneralSection({ visible, searching }: { visible: (itemId: string) => boolean; searching: boolean }) {
  const general = useSettings((state) => state.settings.general)
  const update = useSettings((state) => state.update)
  const laterPresets = general.laterPresets ?? DEFAULT_LATER_PRESETS
  const runningSend = useRunningSend((state) => state.preference)
  const setRunningSend = useRunningSend((state) => state.setPreference)
  const [language, setLanguage] = useState(readLocalePreference)
  const [languagePending, setLanguagePending] = useState(false)

  const changeLanguage = (value: string) => {
    const next = languageOptions.find((option) => option.value === value)?.value
    if (!next || next === language) return
    saveLocalePreference(next)
    setLanguage(next)
    // 重载会丢掉编辑器里未保存的内容，这时只提示稍后生效。
    if (useFiles.getState().tabs.some((tab) => tab.dirty)) setLanguagePending(true)
    else window.location.reload()
  }

  return (
    <div>
      {visible('language') && (
        <SettingRow
          title={LANGUAGE_TITLE}
          description={languagePending
            ? <span role="status" className="text-qn-warn">{t('保存文件并重启应用后生效')}</span>
            : settingText('language').description}
        >
          <Select
            aria-label={LANGUAGE_TITLE}
            value={language}
            options={languageOptions}
            onValueChange={changeLanguage}
          />
        </SettingRow>
      )}

      {visible('chatNotifications') && (
        <SettingRow {...settingText('chatNotifications')} controlClassName="sm:w-auto">
          <Switch label={settingText('chatNotifications').title} checked={general.chatNotifications}
            onChange={(chatNotifications) => void update({ general: { chatNotifications } })} />
        </SettingRow>
      )}

      {(visible('sendKey') || visible('runningSend') || visible('composerShortcuts')) && (
        <SettingsGroup title={t('消息发送')}>
          {visible('sendKey') && (
            <SettingRow {...settingText('sendKey')}>
              <Select
                aria-label={settingText('sendKey').title}
                value={general.sendKey}
                options={[...SEND_KEY_OPTIONS]}
                onValueChange={(value) => {
                  if (isSettingsSendKey(value)) void update({ general: { sendKey: value } })
                }}
              />
            </SettingRow>
          )}
          {visible('runningSend') && (
            <SettingRow
              title={t('运行中发送')}
              description={(
                <>
                  <span className="block">{runningSendHints[runningSend]}</span>
                  {t('仅在此电脑生效，不同步到手机。按 {shortcut} 可临时改用「{mode}」。', {
                    shortcut: SEND_KEY_BINDINGS[general.sendKey].alternate,
                    mode: alternateSendMode(runningSend) === 'steer' ? t('引导') : t('排队'),
                  })}
                </>
              )}
            >
              <Segmented
                ariaLabel={t('运行中发送')}
                value={runningSend}
                options={RUNNING_SEND_SETTING_OPTIONS}
                onChange={setRunningSend}
              />
            </SettingRow>
          )}
          {visible('composerShortcuts') && <ComposerShortcutsSetting />}
        </SettingsGroup>
      )}

      {(visible('autoArchiveDays') || visible('showLater') || visible('laterPresets')) && (
        <SettingsGroup title={t('对话管理')}>
          {visible('autoArchiveDays') && (
            <SettingRow {...settingText('autoArchiveDays')}>
              <Select
                aria-label={settingText('autoArchiveDays').title}
                value={String(general.autoArchiveDays)}
                options={archiveOptions}
                onValueChange={(value) => {
                  const days = Number(value)
                  if (isAutoArchiveDays(days)) void update({ general: { autoArchiveDays: days } })
                }}
              />
            </SettingRow>
          )}
          {visible('showLater') && (
            <SettingRow {...settingText('showLater')} controlClassName="sm:w-auto">
              <Switch label={settingText('showLater').title} checked={general.showLater}
                onChange={(showLater) => void update({ general: { showLater } })} />
            </SettingRow>
          )}
          {visible('laterPresets') && (searching || general.showLater) && (
            <SettingsDisclosure {...settingText('laterPresets')} forceOpen={searching}
              summary={laterPresets.map(laterPresetLabel).join(' · ') || t('仅自定义时间')}>
              <LaterPresetsEditor presets={laterPresets} onChange={(next) => void update({ general: { laterPresets: next } })} />
            </SettingsDisclosure>
          )}
        </SettingsGroup>
      )}
    </div>
  )
}
