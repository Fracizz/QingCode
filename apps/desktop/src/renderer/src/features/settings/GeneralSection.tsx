import { useState } from 'react'
import {
  CODEX_QUOTA_REFRESH_OPTIONS, GLOBAL_ACCESS_AGENTS, accessOptions, alternateSendMode, codexQuotaRefreshLabel,
  isCodexQuotaRefreshMinutes, isGlobalAccessMode, readLocalePreference, saveLocalePreference, t,
  type GlobalAccessAgent, type LocalePreference,
} from '@qn/codex-client'
import { Select } from '../../components/primitives'
import { Checkbox, Modal } from '../../components/ui'
import { AUTO_ARCHIVE_DAYS, DEFAULT_SESSION_PREVIEW_COUNT, SESSION_PREVIEW_COUNTS, isAutoArchiveDays, isSessionPreviewCount, isSettingsSendKey } from '../../../../shared/backendApi'
import { agentLabel } from '../../lib/agents'
import { AccessModeIcon } from '../access/accessIcons'
import { useFiles } from '../files/filesStore'
import { ComposerShortcutsSetting } from './ComposerShortcutsSetting'
import { RUNNING_SEND_SETTING_OPTIONS, useRunningSend } from './runningSend'
import { useSettings } from './settingsStore'
import {
  LANGUAGE_TITLE,
  SEND_KEY_BINDINGS,
  SEND_KEY_OPTIONS,
} from './settingsModel'
import { Segmented, SettingRow } from './fields'

const archiveOptions = AUTO_ARCHIVE_DAYS.map((days) => ({
  value: String(days),
  label: days === 0 ? t('永不') : days === 1 ? t('1 天') : t('{days} 天', { days }),
}))

const sessionPreviewOptions = SESSION_PREVIEW_COUNTS.map((count) => ({
  value: String(count),
  label: count === DEFAULT_SESSION_PREVIEW_COUNT ? t('{count}（默认）', { count }) : String(count),
}))

const codexQuotaRefreshOptions = CODEX_QUOTA_REFRESH_OPTIONS.map((minutes) => ({
  value: String(minutes), label: codexQuotaRefreshLabel(minutes),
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

export function GeneralSection({ visible }: { visible: (itemId: string) => boolean }) {
  const general = useSettings((state) => state.settings.general)
  const update = useSettings((state) => state.update)
  const runningSend = useRunningSend((state) => state.preference)
  const setRunningSend = useRunningSend((state) => state.setPreference)
  const [confirmFullAccess, setConfirmFullAccess] = useState<GlobalAccessAgent | null>(null)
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

      {visible('sendKey') && (
        <SettingRow title={t('发送快捷键')} description={t('设置对话输入框的发送和换行按键。')}>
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
          description={(
            <>
              <span className="block">{runningSendHints[runningSend]}</span>
              {t('仅在本机生效。按 {shortcut} 可临时改用「{mode}」。', {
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

      {visible('showTurnDelivery') && (
        <SettingRow title={t('本轮交付卡片')} description={t('主对话足够宽时，在右侧显示待处理事项、子代理、后台任务、本轮文件改动和验证结果。')}>
          <Checkbox checked={general.showTurnDelivery} onChange={(value) => void update({ general: { showTurnDelivery: value } })}>
            {t('显示本轮交付卡片')}
          </Checkbox>
        </SettingRow>
      )}

      {visible('restoreLastTargetOnStartup') && (
        <SettingRow title={t('启动时自动连接上次使用的目标')} description={t('开启后会连接并切换到上次使用的目标。SSH 主机需开启该主机的自动连接。')}>
          <Checkbox
            checked={general.restoreLastTargetOnStartup}
            onChange={(value) => void update({ general: { restoreLastTargetOnStartup: value } })}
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

      {visible('codexQuotaRefreshMinutes') && (
        <SettingRow title={t('Codex 额度自动刷新间隔')} description={t('仅在界面可见且目标活跃时自动查询。')}>
          <Select
            aria-label={t('Codex 额度自动刷新间隔')}
            value={String(general.codexQuotaRefreshMinutes)}
            options={codexQuotaRefreshOptions}
            onValueChange={(value) => {
              const minutes = Number(value)
              if (isCodexQuotaRefreshMinutes(minutes)) void update({ general: { codexQuotaRefreshMinutes: minutes } })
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
