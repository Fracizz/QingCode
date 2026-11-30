import { useRef, useState } from 'react'
import { GLOBAL_ACCESS_AGENTS, accessOptions, isGlobalAccessMode, readLocalePreference, saveLocalePreference, t, type GlobalAccessAgent, type LocalePreference } from '@qn/codex-client'
import { Select } from '../../components/primitives'
import { Checkbox, Modal } from '../../components/ui'
import { DEFAULT_FONT_SIZES, fontSizeOptions, isFontSize } from '../../../../shared/fontSizes'
import { AUTO_ARCHIVE_DAYS, DEFAULT_SESSION_PREVIEW_COUNT, SESSION_PREVIEW_COUNTS, isAutoArchiveDays, isSessionPreviewCount } from '../../../../shared/backendApi'
import { agentLabel } from '../../lib/agents'
import { useFiles } from '../files/filesStore'
import { ComposerShortcutsSetting } from './ComposerShortcutsSetting'
import { RUNNING_SEND_SETTING_OPTIONS, useRunningSend } from './runningSend'
import { useSettings } from './settingsStore'
import {
  DENSITY_OPTIONS,
  FONT_SIZE_SETTINGS,
  LANGUAGE_TITLE,
  SEND_KEY_OPTIONS,
  THEME_OPTIONS,
  isSettingsDensity,
  isSettingsSendKey,
  isSettingsTheme,
} from './settingsModel'
import { SectionHeading, Segmented, SettingRow } from './fields'
import { readLocalFontFamilies, type LocalFontFamily } from './localFonts'

const archiveOptions = AUTO_ARCHIVE_DAYS.map((days) => ({
  value: String(days),
  label: days === 0 ? t('永不') : days === 1 ? t('1 天') : t('{days} 天', { days }),
}))

const sessionPreviewOptions = SESSION_PREVIEW_COUNTS.map((count) => ({
  value: String(count),
  label: count === DEFAULT_SESSION_PREVIEW_COUNT ? t('{count}（默认）', { count }) : String(count),
}))

// 语言名称始终用本语言书写，看不懂当前界面语言也能选回来。
const languageOptions: Array<{ value: LocalePreference; label: string }> = [
  { value: 'system', label: t('跟随系统') },
  { value: 'zh', label: '中文' }, // i18n-ignore: 语言名称用本语言书写
  { value: 'en', label: 'English' },
]

const genericFontFamilies = [
  { name: '', label: t('默认字体'), monospace: true },
  { name: 'sans-serif', label: t('无衬线字体'), monospace: false },
  { name: 'serif', label: t('衬线字体'), monospace: false },
  { name: 'monospace', label: t('等宽字体'), monospace: true },
]

export function GeneralSection({ visible }: { visible: (itemId: string) => boolean }) {
  const general = useSettings((state) => state.settings.general)
  const update = useSettings((state) => state.update)
  const runningSend = useRunningSend((state) => state.preference)
  const setRunningSend = useRunningSend((state) => state.setPreference)
  const fontSizes = FONT_SIZE_SETTINGS.filter(({ id }) => visible(id))
  const [localFonts, setLocalFonts] = useState<LocalFontFamily[]>([])
  const loadingFonts = useRef(false)
  const [confirmFullAccess, setConfirmFullAccess] = useState<GlobalAccessAgent | null>(null)
  const [language, setLanguage] = useState(readLocalePreference)
  const [languagePending, setLanguagePending] = useState(false)

  const openFontList = (open: boolean) => {
    if (!open || localFonts.length || loadingFonts.current) return
    loadingFonts.current = true
    // 在打开菜单的手势中读取本机字体。接口不可用时仍能选通用字体。
    void readLocalFontFamilies().then(setLocalFonts, () => {}).finally(() => {
      loadingFonts.current = false
    })
  }

  const fontOptions = (selected: string, monospaceOnly: boolean) => {
    const options = new Map<string, string>()
    for (const font of genericFontFamilies) {
      if (!monospaceOnly || font.monospace) options.set(font.name, font.label)
    }
    for (const font of localFonts) {
      if ((!monospaceOnly || font.monospace) && !options.has(font.name)) options.set(font.name, font.name)
    }
    if (selected && !options.has(selected)) options.set(selected, selected)
    return Array.from(options, ([name, label]) => ({ value: `font:${name}`, label }))
  }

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
      {visible('sendKey') && (
        <SettingRow title={t('发送快捷键')} description={t('决定输入框里 Enter 与 Ctrl+Enter 的行为。')}>
          <Select
            aria-label={t('发送快捷键')}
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
          description={t('对话运行时发送消息的默认处理，仅保存在本机。无法引导时直接发送或排队，不会打断当前一轮。Ctrl+Enter 临时改用另一种方式（发送键为 Ctrl+Enter 时用 Ctrl+Shift+Enter）。')}
        >
          <Segmented
            value={runningSend}
            options={RUNNING_SEND_SETTING_OPTIONS}
            onChange={setRunningSend}
          />
        </SettingRow>
      )}

      {visible('composerShortcuts') && <ComposerShortcutsSetting />}

      {visible('autoConnectLast') && (
        <SettingRow title={t('启动时自动连接上次使用的目标')} description={t('在后台尝试连接，并通过 SSH 检查远端 Server 更新。')}>
          <Checkbox
            checked={general.autoConnectLast}
            onChange={(value) => void update({ general: { autoConnectLast: value } })}
          >
            {t('启动时自动连接')}
          </Checkbox>
        </SettingRow>
      )}

      {visible('autoArchiveDays') && (
        <SettingRow
          title={t('自动归档不活跃的对话')}
          description={t('本机连接就绪时，定期归档超过所选天数未更新的对话，保留置顶和正在使用的对话。')}
        >
          <Select
            aria-label={t('自动归档不活跃的对话')}
            value={String(general.autoArchiveDays)}
            options={archiveOptions}
            onValueChange={(value) => {
              const days = Number(value)
              if (isAutoArchiveDays(days)) void update({ general: { autoArchiveDays: days } })
            }}
          />
        </SettingRow>
      )}

      {visible('sessionPreviewCount') && (
        <SettingRow title={t('每个项目默认显示的对话数')}>
          <Select
            aria-label={t('每个项目默认显示的对话数')}
            value={String(general.sessionPreviewCount)}
            options={sessionPreviewOptions}
            onValueChange={(value) => {
              const count = Number(value)
              if (isSessionPreviewCount(count)) void update({ general: { sessionPreviewCount: count } })
            }}
          />
        </SettingRow>
      )}

      {visible('globalAccessModes') && (
        <SettingRow
          title={t('权限总控')}
          description={t('未单独设置权限的对话继承对应 Agent 的档位，桌面和手机同步生效。')}
        >
          <div className="space-y-2">
            {GLOBAL_ACCESS_AGENTS.map((agent) => (
              <div key={agent} className="grid grid-cols-[3.75rem_minmax(0,1fr)] items-center gap-2">
                <span className="text-qn-muted">{agentLabel(agent)}</span>
                <Select
                  aria-label={t('{agent} 权限总控', { agent: agentLabel(agent) })}
                  value={general.globalAccessModes[agent]}
                  options={accessOptions[agent].map(({ mode, label, hint }) => ({ value: mode, label, description: hint }))}
                  onValueChange={(value) => {
                    if (!isGlobalAccessMode(value) || value === general.globalAccessModes[agent]) return
                    if (value === 'fullAccess') setConfirmFullAccess(agent)
                    else void update({ general: { globalAccessModes: { [agent]: value } } })
                  }}
                />
              </div>
            ))}
            <p className="text-ui-sm text-qn-muted">{t('pi 不经审批直接执行工具。')}</p>
          </div>
        </SettingRow>
      )}

      {visible('density') && (
        <SettingRow
          title={t('界面密度')}
          description={t('紧凑模式缩小界面间距，字体大小可单独调整。')}
        >
          <Segmented
            value={general.density}
            options={DENSITY_OPTIONS}
            onChange={(value) => {
              if (isSettingsDensity(value)) void update({ general: { density: value } })
            }}
          />
        </SettingRow>
      )}

      {visible('theme') && (
        <SettingRow title={t('主题')} description={t('深色为默认；灰色整体抬亮一档，浅色为白底。立即生效。')}>
          <Segmented
            value={general.theme}
            options={THEME_OPTIONS}
            onChange={(value) => {
              if (isSettingsTheme(value)) void update({ general: { theme: value } })
            }}
          />
        </SettingRow>
      )}

      {visible('language') && (
        <SettingRow
          title={LANGUAGE_TITLE}
          description={languagePending
            ? <span role="status" className="text-qn-warn">{t('保存文件并重启应用后生效')}</span>
            : t('切换后重新加载界面。')}
        >
          <Select
            aria-label={LANGUAGE_TITLE}
            value={language}
            options={languageOptions}
            onValueChange={changeLanguage}
          />
        </SettingRow>
      )}

      {fontSizes.length > 0 && (
        <section className="mt-6">
          <SectionHeading title={t('字体与字号')} />
          {fontSizes.map(({ id, title, familyId, familyTitle, description }) => {
            const sizeSelect = (
              <Select
                aria-label={title}
                value={String(general[id])}
                options={fontSizeOptions(id).map((size) => ({
                  value: String(size),
                  label: size === DEFAULT_FONT_SIZES[id] ? t('{size} px（默认）', { size }) : `${size} px`,
                }))}
                onValueChange={(value) => {
                  const size = Number(value)
                  if (isFontSize(id, size)) void update({ general: { [id]: size } })
                }}
              />
            )
            return (
              <SettingRow key={id} title={familyTitle ?? title} description={description} controlClassName={familyId ? 'sm:w-80' : 'sm:w-36'}>
                {familyId ? (
                  <div className="grid grid-cols-[minmax(0,1fr)_9rem] gap-2">
                    <Select
                      aria-label={familyTitle}
                      value={`font:${general[familyId]}`}
                      options={fontOptions(general[familyId], familyId === 'terminalFontFamily')}
                      onOpenChange={openFontList}
                      onValueChange={(value) => void update({ general: { [familyId]: value.slice('font:'.length) } })}
                    />
                    {sizeSelect}
                  </div>
                ) : sizeSelect}
              </SettingRow>
            )
          })}
        </section>
      )}
      {confirmFullAccess && (
        <Modal
          title={t('将 {agent} 的权限总控设为完全访问？', { agent: agentLabel(confirmFullAccess) })}
          description={t('此设置作用于桌面和手机上继承权限总控的 {agent} 对话。', { agent: agentLabel(confirmFullAccess) })}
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
    </div>
  )
}
