import {
  CODEX_QUOTA_REFRESH_OPTIONS, codexQuotaRefreshLabel, DEFAULT_LATER_PRESETS, laterPresetLabel, readLocalePreference, saveLocalePreference, t, updateSourceLabel, type LocalePreference,
  MOBILE_NOTIFICATION_TYPES, type MobileNotificationType, readUpdateChecks, saveUpdateCheck, subscribeUpdateStatus, updateStatusText, updateIntervalOptions,
} from '@qn/codex-client'
import {
  ALargeSmall, BatteryCharging, Blend, CalendarDays, Clock, Power, Bell, Check, ChevronRight, Cpu, CornerDownLeft, CornerDownRight, Download, Globe, Image, ImageDown, Info, Languages, Layers, List, Minus, Moon, Palette, PanelTop, Plus, Sparkles,
  BellOff, BellRing, CircleAlert, CircleCheck, MessageCircleQuestion, Settings, ShieldCheck, SlidersHorizontal,
  RotateCw, Sun, Trash2, Wifi, type LucideIcon,
} from 'lucide-react'
import { useEffect, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { appReleasePages, githubRepositoryUrl } from '../../../../../packages/protocol/src/appUpdates'
import {
  browserPushUnavailable, browserWakeLockAvailable, browserWakeLockEnabled, readBrowserPushSettings,
  setBrowserPushEnabled, setBrowserWakeLock, type BrowserPushSettings,
} from '../browserCapabilities'
import { browserBuild } from '../browserGateway'
import { DEFAULT_CHAT_FONT, MAX_CHAT_FONT, MIN_CHAT_FONT, readChatFont, saveChatFont } from '../chatFont'
import type { MobileTrafficRow } from '@qn/protocol'
import { GLASS_TRANSPARENCY_STEP, LEGIBLE_GLASS_TRANSPARENCY, MAX_GLASS_TRANSPARENCY } from '../../../../desktop/src/shared/backendApi'
import { LaterPresetsEditor } from '../../../../desktop/src/renderer/src/components/LaterPresetsEditor'
import { callDevice, getGateway } from '../client'
import { activeConnection } from '../store/chatState'
import { formatBytes } from '../viewer'
import { copyWithFeedback } from '../clipboard'
import { clearLinkJournal, linkJournalEntries, subscribeLinkJournal } from '../linkJournal'
import { SESSION_PREVIEW_COUNTS, useMobilePreferences, type MobileTheme } from '../mobilePreferences'
import { getWindowNativePort, NativeRequestError, setNativeLocale } from '../native'
import type { TerminalGpuAcceleration } from '../terminalGpu'
import { clearSandboxImages } from '../sandboxImages'
import { clearCachedHistory } from '../offlineHistory'
import { friendlyError } from '../state'
import { releaseEventStream, useApp } from '../store'
import { checkForAppUpdates } from './AppUpdateDialog'
import { Button, Dialog, Note } from './ui'
import { toast } from '../toast'

// 与电脑版主题一致：深色（默认）、灰色、浅色。
const themes: readonly { value: MobileTheme; label: string }[] = [
  { value: 'dark', label: t('深色') },
  { value: 'gray', label: t('灰色') },
  { value: 'light', label: t('浅色') },
]

const sessionPreviewOptions = SESSION_PREVIEW_COUNTS.map((value) => ({ value, label: String(value) }))
const codexQuotaRefreshOptions = CODEX_QUOTA_REFRESH_OPTIONS.map((value) => ({ value, label: codexQuotaRefreshLabel(value) }))

const runningSendOptions = [
  { value: 'queue', label: t('排队') },
  { value: 'steer', label: t('引导') },
  { value: 'interrupt', label: t('插入') },
] as const

const imageCompressionOptions = [
  { value: 'high', label: t('高（体积最小）') },
  { value: 'medium', label: t('中（默认）') },
  { value: 'low', label: t('低（画质最好）') },
] as const

const terminalGpuOptions: readonly { value: TerminalGpuAcceleration; label: string }[] = [
  { value: 'auto', label: t('自动') },
  { value: 'on', label: t('开') },
  { value: 'off', label: t('关') },
]

const languages: readonly { value: LocalePreference; label: string }[] = [
  { value: 'system', label: t('跟随系统') },
  // i18n-ignore: 语言名称始终用本语言书写
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
]

function changeLanguage(preference: LocalePreference) {
  saveLocalePreference(preference)
  setNativeLocale(preference)
  releaseEventStream()
  window.location.reload()
}

/** 设置分组：一个圆角容器，同组各行共用背景，不逐行描边。title 不显示，只供读屏。 */
function SettingGroup({ title, footnote, children }: { title: string; footnote?: string; children: ReactNode }) {
  return (
    <section className="qn-settings-section" aria-label={title}>
      <div className="qn-settings-group">{children}</div>
      {footnote && <p className="qn-settings-footnote">{footnote}</p>}
    </section>
  )
}

function RowText({ title, hint }: { title: string; hint?: ReactNode }) {
  return (
    <span className="qn-setting-text">
      <span className="qn-setting-title">{title}</span>
      {hint && <span className="qn-setting-hint">{hint}</span>}
    </span>
  )
}

function RowIcon({ icon: Icon }: { icon: LucideIcon }) {
  return <Icon className="qn-setting-icon" size={22} strokeWidth={1.75} aria-hidden />
}

/** 选项行：右侧显示当前值，点开后在底部弹层里选择；选项说明放进弹层，行内只留标题。 */
function ChoiceRow<T extends string | boolean | number>({
  icon, title, value, options, onChange, hint, disabled,
}: {
  icon: LucideIcon
  title: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (value: T) => void
  hint?: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const current = options.find((option) => option.value === value)
  return (
    <>
      <button type="button" className="qn-setting-row qn-setting-link" disabled={disabled} aria-haspopup="dialog"
        onClick={() => setOpen(true)}>
        <RowIcon icon={icon} />
        <RowText title={title} />
        <span className="qn-setting-value">{current?.label}</span>
        <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
      </button>
      {/* 挂到 body：选项面板不嵌在全屏设置页的 DOM 里。 */}
      {open && createPortal(
        <Dialog title={title} onClose={() => setOpen(false)}>
          {hint && <p className="qn-select-hint">{hint}</p>}
          <div className="qn-sheet-options" role="radiogroup" aria-label={title}>
            {options.map((option) => (
              <button type="button" role="radio" key={String(option.value)} className="qn-select-option"
                aria-checked={option.value === value}
                onClick={() => {
                  setOpen(false)
                  if (option.value !== value) onChange(option.value)
                }}>
                <span>{option.label}</span>
                <Check size={18} aria-hidden />
              </button>
            ))}
          </div>
        </Dialog>,
        document.body,
      )}
    </>
  )
}

/** 开关行：整行可点，轨道用全圆端点表达可滑动。 */
function SwitchRow({ icon, title, hint, checked, onChange, disabled }: {
  icon: LucideIcon
  title: string
  hint?: string
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={title} disabled={disabled}
      className="qn-setting-row qn-setting-link" onClick={() => onChange(!checked)}>
      <RowIcon icon={icon} />
      <RowText title={title} hint={hint} />
      <span className="qn-switch" aria-hidden />
    </button>
  )
}

/** 拖动时页面立即变化，不必松手再看效果。 */
function TransparencyRow({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  return (
    <div className="qn-setting-row qn-range-row">
      <RowIcon icon={Blend} />
      <RowText title={t('玻璃透明度')}
        hint={t('超过 {limit}% 后，后方内容较亮或较杂时，菜单和弹窗里的文字可能看不清。', { limit: LEGIBLE_GLASS_TRANSPARENCY })} />
      <output className="qn-setting-value">{value}%</output>
      <input type="range" aria-label={t('玻璃透明度')} aria-valuetext={`${value}%`} min={0} max={MAX_GLASS_TRANSPARENCY}
        step={GLASS_TRANSPARENCY_STEP} value={value} style={{ '--qn-range': `${value}%` } as CSSProperties}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)} />
    </div>
  )
}

/** 主题直接铺开：点一下立即看到效果，不必进弹层。 */
function ThemeRow({ value, onChange }: { value: MobileTheme; onChange: (value: MobileTheme) => void }) {
  return (
    <div className="qn-setting-row qn-theme-row">
      <RowIcon icon={Palette} />
      <RowText title={t('主题')} />
      <div className="qn-theme-options" role="radiogroup" aria-label={t('主题')}>
        {themes.map((theme) => (
          <button type="button" role="radio" key={theme.value} aria-checked={theme.value === value}
            onClick={() => { if (theme.value !== value) onChange(theme.value) }}>
            <span className="qn-theme-swatch" data-swatch={theme.value} aria-hidden />
            {theme.label}
          </button>
        ))}
      </div>
    </div>
  )
}

const notificationOptions: Record<MobileNotificationType, { icon: LucideIcon; title: string }> = {
  action: { icon: ShieldCheck, title: t('审批、登录及其他待处理事项') },
  question: { icon: MessageCircleQuestion, title: t('等待回答') },
  failed: { icon: CircleAlert, title: t('运行失败') },
  done: { icon: CircleCheck, title: t('任务完成') },
  reminder: { icon: Bell, title: t('Agent 主动提醒') },
}

function openNotificationSettings(channel?: 'connection') {
  void callDevice('notifications.settings', channel ? { channel } : {}).catch(() =>
    toast(t('请在系统设置中打开 QingCode 的通知设置。'), { tone: 'warn' }))
}

function NotificationSettings({ background, savingBackground, reportSave }: { background: boolean; savingBackground: boolean; reportSave: (ok: boolean) => void }) {
  const enabled = useMobilePreferences((state) => state.chatNotifications)
  const muted = useMobilePreferences((state) => state.mutedNotifications)
  const update = useMobilePreferences((state) => state.update)
  const [open, setOpen] = useState(false)
  const [allowed, setAllowed] = useState<boolean | null>(null)
  const [testing, setTesting] = useState(false)
  const [version] = useState(() => getWindowNativePort()?.notificationVersion?.() ?? 0)
  const title = t('通知类型与测试')
  const blocked = t('请在系统设置中允许 QingCode 发送对话通知。')

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const refresh = () => {
      void callDevice<boolean>('notifications.allowed').then((result) => {
        if (!cancelled) setAllowed(result)
      }).catch(() => {
        if (!cancelled) setAllowed(null)
      })
    }
    refresh()
    // 授权弹窗关闭时有些机型只恢复窗口焦点。
    window.addEventListener('qn-resume', refresh)
    window.addEventListener('qn-notification-focus', refresh)
    return () => {
      cancelled = true
      window.removeEventListener('qn-resume', refresh)
      window.removeEventListener('qn-notification-focus', refresh)
    }
  }, [enabled])

  async function testNotification() {
    setTesting(true)
    try {
      const body = t('测试成功，你可以收到通知了。')
      const sent = await callDevice<boolean>('notifications.show', version >= 3 ? { body, category: 'test' } : { body })
      setAllowed(sent)
    } catch {
      toast(t('测试通知发送失败，请重试。'), { tone: 'error', key: 'notification-test' })
    } finally {
      setTesting(false)
    }
  }

  return (
    <>
      <SwitchRow icon={Bell} title={t('是否通知消息')} checked={enabled} disabled={savingBackground}
        hint={enabled && allowed === false ? blocked : background
          ? t('通知隐藏对话标题和正文。关闭消息通知也会暂停后台连接。')
          : t('锁屏或切到后台时需开启「后台保持连接」。')}
        onChange={(value) => {
          reportSave(update({ chatNotifications: value, backgroundWithoutNotifications: false }))
          setAllowed(null)
          if (value) void callDevice('notifications.request').catch(() => setAllowed(false))
        }} />
      {enabled && (
        <button type="button" className="qn-setting-row qn-setting-link" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <RowIcon icon={SlidersHorizontal} />
          <RowText title={title} />
          <span className="qn-setting-value">{t('已开启 {count} 项', { count: MOBILE_NOTIFICATION_TYPES.length - muted.length })}</span>
          <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
        </button>
      )}
      {enabled && open && createPortal(
        <Dialog title={title} onClose={() => setOpen(false)}>
          <SettingGroup title={t('通知类型')} footnote={t('静音后仍可在应用内查看消息，任务计数不变。')}>
            {MOBILE_NOTIFICATION_TYPES.map((type) => (
              <SwitchRow key={type} {...notificationOptions[type]} checked={!muted.includes(type)}
                onChange={(value) => reportSave(update({
                  mutedNotifications: value ? muted.filter((item) => item !== type) : [...muted, type],
                }))} />
            ))}
          </SettingGroup>
          <SettingGroup title={t('系统通知设置')}>
            {version >= 3 && (
              <button type="button" className="qn-setting-row qn-setting-link"
                onClick={() => openNotificationSettings()}>
                <RowIcon icon={Settings} />
                <RowText title={t('系统通知设置')} hint={allowed === false ? blocked : t('管理通知权限、声音和振动。')} />
                <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
              </button>
            )}
            <button type="button" className="qn-setting-row qn-setting-link" disabled={testing || allowed === false}
              onClick={() => void testNotification()}>
              <RowIcon icon={BellRing} />
              <RowText title={t('发送测试通知')} hint={version < 3 && allowed === false ? blocked : t('仅测试本机通知，无需连接电脑。')} />
            </button>
          </SettingGroup>
        </Dialog>, document.body,
      )}
    </>
  )
}

function TelemetrySettings() {
  const status = useSyncExternalStore(subscribeUpdateStatus, updateStatusText)
  const [checks, setChecks] = useState(readUpdateChecks)
  const [error, setError] = useState(false)
  const change = (...args: Parameters<typeof saveUpdateCheck>) => {
    const saved = saveUpdateCheck(...args)
    if (saved) setChecks(readUpdateChecks())
    setError(!saved)
  }

  return (
    <SettingGroup title={t('软件更新')}
      footnote={t('检查时会从 GitHub 和已配置的发布镜像获取版本信息，在本机比较版本。发现新版本后，由你决定是否下载和安装。')}>
      <div className="qn-setting-row" aria-live="polite">
        <RowIcon icon={Info} />
        <RowText title={t('检查记录')} hint={<span className="whitespace-pre-line">{status}</span>} />
      </div>
      <SwitchRow icon={Power} title={t('启动时检查更新')}
        hint={t('每次重新启动应用时检查更新。')}
        checked={checks.startup} onChange={(value) => change('startup', value)} />
      <SwitchRow icon={Clock} title={t('定期检查更新')}
        hint={t('默认每 6 小时检查一次。自动检查失败时，15 分钟后仅重试一次。')}
        checked={checks.periodic} onChange={(value) => change('periodic', value)} />
      <ChoiceRow icon={CalendarDays} title={t('检查频率')} value={checks.intervalDays} options={updateIntervalOptions()}
        disabled={!checks.periodic} onChange={(value) => change('intervalDays', value)} />
      {error && <Note tone="error" message={t('无法保存更新检查设置，请重试。')} />}
    </SettingGroup>
  )
}

export function MobileSettings({ onClose }: { onClose: () => void }) {
  const [viewLinkJournal, setViewLinkJournal] = useState(false)
  const theme = useMobilePreferences((state) => state.theme)
  const followSystemDark = useMobilePreferences((state) => state.followSystemDark)
  const material = useMobilePreferences((state) => state.material)
  const glassTransparency = useMobilePreferences((state) => state.glassTransparency)
  const reduceMotion = useMobilePreferences((state) => state.reduceMotion)
  const sessionPreviewCount = useMobilePreferences((state) => state.sessionPreviewCount)
  const codexQuotaRefreshMinutes = useMobilePreferences((state) => state.codexQuotaRefreshMinutes)
  const sendKey = useMobilePreferences((state) => state.sendKey)
  const runningSend = useMobilePreferences((state) => state.runningSend)
  const imageCompression = useMobilePreferences((state) => state.imageCompression)
  const showViewedImages = useMobilePreferences((state) => state.showViewedImages)
  const showInlineHtml = useMobilePreferences((state) => state.showInlineHtml)
  const showLater = useMobilePreferences((state) => state.showLater)
  const laterPresets = useMobilePreferences((state) => state.laterPresets) ?? DEFAULT_LATER_PRESETS
  const [editLaterPresets, setEditLaterPresets] = useState(false)
  const terminalGpu = useMobilePreferences((state) => state.terminalGpu)
  const terminalSendKey = useMobilePreferences((state) => state.terminalSendKey)
  const update = useMobilePreferences((state) => state.update)
  const [chatFont, setChatFont] = useState(readChatFont)
  const [localError, setLocalError] = useState<string | null>(null)
  const [version, setVersion] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const background = useApp((state) => state.backgroundConnectionEnabled)
  const deviceId = useApp((state) => state.activeId)
  const hasConnections = useApp((state) => state.connections.length > 0)
  const [clearingHistory, setClearingHistory] = useState(false)
  const [savingBackground, setSavingBackground] = useState(false)
  const [backgroundError, setBackgroundError] = useState<string | null>(null)
  // null 表示原生壳不支持查询，旧版安装包不显示这一行。
  const [batteryExempt, setBatteryExempt] = useState<boolean | null>(null)
  const [openingBattery, setOpeningBattery] = useState(false)
  const [keepScreenOn, setKeepScreenOn] = useState<boolean | null>(() =>
    browserBuild && browserWakeLockAvailable() ? browserWakeLockEnabled() : null,
  )
  const [savingScreen, setSavingScreen] = useState(false)
  const [screenError, setScreenError] = useState<string | null>(null)
  const [pushSettings, setPushSettings] = useState<BrowserPushSettings | null>(null)
  const [savingPush, setSavingPush] = useState(false)
  const [pushError, setPushError] = useState<string | null>(null)
  const pushUnavailable = browserBuild ? browserPushUnavailable() : null
  const native = Boolean(getWindowNativePort())

  useEffect(() => {
    if (!native) return
    let cancelled = false
    void callDevice<{ versionName: string }>('updates.status').then((result) => {
      if (!cancelled) setVersion(result.versionName)
    }).catch((err: unknown) => {
      if (!cancelled) setError(friendlyError(err, t('无法读取应用版本')))
    })
    void callDevice<boolean>('screen.get').then((value) => {
      if (!cancelled) setKeepScreenOn(value)
    }).catch((err: unknown) => {
      if (!cancelled && !(err instanceof NativeRequestError && err.code === 'unsupported')) {
        setScreenError(friendlyError(err, t('无法读取屏幕常亮设置')))
      }
    })
    return () => { cancelled = true }
  }, [native])

  useEffect(() => {
    if (!native || !background) return
    let cancelled = false
    const refresh = () => {
      void callDevice<{ ignoring?: unknown }>('battery.status').then((result) => {
        if (!cancelled) setBatteryExempt(result?.ignoring === true)
      }).catch(() => {
        if (!cancelled) setBatteryExempt(null)
      })
    }
    refresh()
    // 从系统设置返回后重新读取豁免状态。
    window.addEventListener('qn-resume', refresh)
    return () => {
      cancelled = true
      window.removeEventListener('qn-resume', refresh)
    }
  }, [native, background])

  useEffect(() => {
    if (!browserBuild || pushUnavailable || !deviceId) return
    let cancelled = false
    setPushError(null)
    void readBrowserPushSettings(deviceId).then((settings) => {
      if (!cancelled) setPushSettings(settings)
    }).catch((err: unknown) => {
      if (!cancelled) setPushError(friendlyError(err, t('网页通知设置失败')))
    })
    return () => { cancelled = true }
  }, [deviceId, pushUnavailable])

  const changeBackground = async (enabled: boolean) => {
    setBackgroundError(null)
    setSavingBackground(true)
    try {
      await callDevice<boolean>('background.set', { enabled })
      if (!useMobilePreferences.getState().chatNotifications) {
        reportLocalSave(update({ backgroundWithoutNotifications: enabled }))
      }
      useApp.setState({ backgroundConnectionEnabled: enabled })
    } catch (err) {
      setBackgroundError(friendlyError(err, t('无法保存后台连接设置')))
    } finally {
      setSavingBackground(false)
    }
  }

  async function openBatterySettings() {
    setBackgroundError(null)
    setOpeningBattery(true)
    try {
      await callDevice('battery.request')
    } catch (err) {
      setBackgroundError(friendlyError(err, t('无法打开电池优化设置')))
    } finally {
      setOpeningBattery(false)
    }
  }

  async function changeScreen(enabled: boolean) {
    setScreenError(null)
    setSavingScreen(true)
    try {
      setKeepScreenOn(await (browserBuild ? setBrowserWakeLock(enabled) : callDevice<boolean>('screen.set', { enabled })))
    } catch (err) {
      setScreenError(friendlyError(err, t('无法保存屏幕常亮设置')))
    } finally {
      setSavingScreen(false)
    }
  }

  async function changePush(enabled: boolean) {
    if (!pushSettings || pushSettings.deviceId !== deviceId) return
    setPushError(null)
    setSavingPush(true)
    try {
      setPushSettings(await setBrowserPushEnabled(pushSettings, enabled))
    } catch (err) {
      setPushError(friendlyError(err, t('网页通知设置失败')))
    } finally {
      setSavingPush(false)
    }
  }

  function reportLocalSave(ok: boolean) {
    setLocalError(ok ? null : t('无法保存到本机存储，重启后可能恢复到上次保存值。'))
  }

  function changeChatFont(value: number) {
    setChatFont(value)
    reportLocalSave(saveChatFont(value))
  }

  async function clearHistory() {
    setLocalError(null)
    setClearingHistory(true)
    clearSandboxImages()
    const results = await Promise.all(useApp.getState().connections.map(({ id }) => clearCachedHistory(id)))
    setClearingHistory(false)
    if (results.every(Boolean)) toast(t('离线对话缓存已清除'))
    else setLocalError(t('部分离线对话缓存未能清除'))
  }

  return (
    <Dialog title={t('应用设置')} onClose={onClose} placement="full">
      <div className="qn-settings">
        {localError && <Note tone="error" message={localError} />}
        <SettingGroup title={t('外观')}>
          {/* i18n-ignore: 语言入口固定双语，看不懂当前语言时也能找到 */}
          <ChoiceRow icon={Languages} title="语言 / Language" value={readLocalePreference()} options={languages}
            onChange={changeLanguage} />
          <ThemeRow value={theme} onChange={(value) => reportLocalSave(update({ theme: value }))} />
          <SwitchRow icon={Moon} title={t('跟随系统深色模式')} checked={followSystemDark}
            hint={t('系统退出深色模式后，恢复上面选的主题。')}
            onChange={(value) => reportLocalSave(update({ followSystemDark: value }))} />
          <ChoiceRow icon={Layers} title={t('材质')} value={material}
            options={[{ value: 'standard', label: t('标准') }, { value: 'glass', label: t('玻璃') }]}
            onChange={(value) => reportLocalSave(update({ material: value }))}
            hint={t('选「玻璃」后，页面透出底层柔光，菜单、弹层和输入框透出后方内容。系统开启减少透明度或高对比度时自动用实色。')} />
          {material === 'glass' && <TransparencyRow value={glassTransparency}
            onChange={(value) => reportLocalSave(update({ glassTransparency: value }))} />}
          <ChoiceRow icon={Sparkles} title={t('界面动效')} value={reduceMotion}
            options={[{ value: false, label: t('跟随系统') }, { value: true, label: t('减少动效') }]}
            onChange={(value) => reportLocalSave(update({ reduceMotion: value }))} />
          <ChoiceRow icon={List} title={t('每个项目默认显示的对话数')} value={sessionPreviewCount}
            options={sessionPreviewOptions} onChange={(value) => reportLocalSave(update({ sessionPreviewCount: value }))} />
        </SettingGroup>

        <SettingGroup title={t('对话')}>
          <div className="qn-setting-row">
            <RowIcon icon={ALargeSmall} />
            <RowText title={t('对话字号')} hint={t('消息和输入框一起调整。')} />
            <div className="flex shrink-0 flex-col items-end">
              <div className="qn-stepper">
                <button type="button" aria-label={t('缩小对话字号')} disabled={chatFont <= MIN_CHAT_FONT}
                  onClick={() => changeChatFont(chatFont - 1)}><Minus size={16} aria-hidden /></button>
                <output aria-label={t('当前对话字号')}>{chatFont} px</output>
                <button type="button" aria-label={t('放大对话字号')} disabled={chatFont >= MAX_CHAT_FONT}
                  onClick={() => changeChatFont(chatFont + 1)}><Plus size={16} aria-hidden /></button>
              </div>
              {chatFont !== DEFAULT_CHAT_FONT && (
                <button type="button" className="qn-setting-reset" onClick={() => changeChatFont(DEFAULT_CHAT_FONT)}>
                  {t('恢复默认')}
                </button>
              )}
            </div>
          </div>
          <ChoiceRow icon={CornerDownLeft} title={t('发送按键')} value={sendKey}
            options={[{ value: 'newline', label: t('回车换行') }, { value: 'send', label: t('回车发送') }]}
            onChange={(value) => reportLocalSave(update({ sendKey: value }))}
            hint={t('Shift+Enter 换行，Ctrl 或 ⌘+Enter 发送。')} />
          <ChoiceRow icon={CornerDownRight} title={t('运行中发送')} value={runningSend} options={runningSendOptions}
            onChange={(value) => reportLocalSave(update({ runningSend: value }))}
            hint={t('无法引导时直接发送或排队，不会打断当前一轮。长按发送键可临时选择其他方式。')} />
          <SwitchRow icon={Image} title={t('显示 Agent 查看的图片')} checked={showViewedImages}
            hint={t('包括工具返回的截图。关闭后不再读取这些图片，可节省流量。Agent 生成的图片仍会显示。')}
            onChange={(value) => reportLocalSave(update({ showViewedImages: value }))} />
          {browserBuild && <SwitchRow icon={PanelTop} title={t('在回复中显示网页')} checked={showInlineHtml}
            hint={t('直接显示 Agent 制作的图表和原型。关闭后点开查看。')}
            onChange={(value) => reportLocalSave(update({ showInlineHtml: value }))} />}
          <SwitchRow icon={Clock} title={t('稍后处理')} checked={showLater}
            hint={t('在对话菜单中显示，把对话移入项目的「稍后」分组，到时标为未读。关闭后，分组中的对话回到原位置。')}
            onChange={(value) => reportLocalSave(update({ showLater: value }))} />
          {showLater && (
            <button type="button" className="qn-setting-row qn-setting-link" aria-haspopup="dialog" onClick={() => setEditLaterPresets(true)}>
              <RowIcon icon={SlidersHorizontal} />
              <RowText title={t('时间选项')} hint={laterPresets.map(laterPresetLabel).join(' · ') || t('仅自定义时间')} />
              <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
            </button>
          )}
          <ChoiceRow icon={ImageDown} title={t('图片压缩')} value={imageCompression} options={imageCompressionOptions}
            onChange={(value) => reportLocalSave(update({ imageCompression: value }))}
            hint={browserBuild ? t('发送前压缩浏览器可读取的图片。压缩越高体积越小，上传越快。')
              : t('发送前压缩图片，HEIF 照片会转成 JPEG。压缩越高体积越小、上传越快；一条消息的图片总大小有上限，图片多时会自动多压一些。')} />
          <ChoiceRow icon={RotateCw} title={t('Codex 和 Pi 额度自动刷新间隔')} value={codexQuotaRefreshMinutes}
            options={codexQuotaRefreshOptions} onChange={(value) => reportLocalSave(update({ codexQuotaRefreshMinutes: value }))}
            hint={t('仅在界面可见且目标活跃时自动刷新。Pi 仅支持 OpenCode Go 额度。')} />
          {hasConnections && (
            <button type="button" className="qn-setting-row qn-setting-link" disabled={clearingHistory}
              onClick={() => void clearHistory()}>
              <RowIcon icon={Trash2} />
              <RowText title={t('清除离线对话缓存')} hint={t('移除这台设备保存的对话正文副本。')} />
            </button>
          )}
        </SettingGroup>

        <SettingGroup title={t('终端')}>
          <ChoiceRow icon={Cpu} title={t('终端 GPU 加速')} value={terminalGpu} options={terminalGpuOptions}
            onChange={(value) => reportLocalSave(update({ terminalGpu: value }))}
            hint={t('用 WebGL 绘制终端，输出多时滚动更流畅。自动：能识别硬件显卡时启用，软件渲染或无法识别时用普通渲染。开：始终尝试 WebGL。关：普通渲染，兼容性最好。WebGL 失败或切到后台丢失时，该终端自动回退普通渲染，重新打开终端后再试。')} />
          <ChoiceRow icon={CornerDownLeft} title={t('终端草稿回车')} value={terminalSendKey}
            options={[{ value: 'newline', label: t('回车换行') }, { value: 'send', label: t('回车发送') }]}
            onChange={(value) => reportLocalSave(update({ terminalSendKey: value }))}
            hint={t('终端草稿框里按回车的行为。选回车发送时 Shift+Enter 换行；任何时候 Ctrl 或 ⌘+Enter 都会发送。')} />
        </SettingGroup>

        {screenError && <Note tone="error" message={screenError} />}
        {backgroundError && <Note tone="error" message={backgroundError} />}
        {pushError && <Note tone="error" message={pushError} />}
        {(browserBuild || keepScreenOn !== null || native) && (
          <SettingGroup title={t('设备')}>
            {keepScreenOn !== null && (
              <SwitchRow icon={Sun} title={t('屏幕常亮')} checked={keepScreenOn} disabled={savingScreen}
                hint={t('在应用位于前台时保持屏幕点亮。')} onChange={(value) => void changeScreen(value)} />
            )}
            {browserBuild && keepScreenOn === null && (
              <div className="qn-setting-row">
                <RowIcon icon={Sun} />
                <RowText title={t('屏幕常亮')} hint={t('屏幕常亮需要支持此功能的 HTTPS 浏览器。')} />
              </div>
            )}
            {native && <NotificationSettings background={background} savingBackground={savingBackground} reportSave={reportLocalSave} />}
            {browserBuild && (pushUnavailable ? (
              <div className="qn-setting-row">
                <RowIcon icon={Bell} />
                <RowText title={t('网页通知')} hint={pushUnavailable} />
              </div>
            ) : (
              <SwitchRow icon={Bell} title={t('网页通知')} checked={pushSettings?.deviceId === deviceId && pushSettings.enabled}
                disabled={!deviceId || pushSettings?.deviceId !== deviceId || savingPush || (!pushSettings.enabled && Notification.permission === 'denied')}
                hint={Notification.permission === 'denied' ? t('请在系统设置中允许此网页的通知') : t('接收最近打开对话的审批和结束通知。')}
                onChange={(value) => void changePush(value)} />
            ))}
            {native && (
              <SwitchRow icon={Wifi} title={t('后台保持连接')} checked={background} disabled={savingBackground}
                hint={t('锁屏或切到后台后继续处理排队消息，通知栏会显示连接状态。')} onChange={(value) => void changeBackground(value)} />
            )}
            {background && (getWindowNativePort()?.notificationVersion?.() ?? 0) >= 4 && (
              <button type="button" className="qn-setting-row qn-setting-link" onClick={() => openNotificationSettings('connection')}>
                <RowIcon icon={BellOff} />
                <RowText title={t('后台连接通知')} hint={t('可在系统设置中隐藏常驻通知，不影响后台连接和对话提醒。')} />
                <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
              </button>
            )}
            {native && background && batteryExempt === true && (
              <div className="qn-setting-row">
                <RowIcon icon={BatteryCharging} />
                <RowText title={t('允许后台运行')}
                  hint={t('已关闭电池优化。部分手机还需在系统设置中允许自启动和后台活动。')} />
                <Check className="qn-setting-chevron" size={18} aria-hidden />
              </div>
            )}
            {native && background && batteryExempt === false && (
              <button type="button" className="qn-setting-row qn-setting-link" disabled={openingBattery}
                onClick={() => void openBatterySettings()}>
                <RowIcon icon={BatteryCharging} />
                <RowText title={t('允许后台运行')}
                  hint={t('系统的电池优化可能在锁屏后断开电脑连接。点此关闭电池优化，部分手机还需允许自启动和后台活动。')} />
                <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
              </button>
            )}
          </SettingGroup>
        )}

        <SettingGroup title={t('连接')}>
          <button type="button" className="qn-setting-row qn-setting-link" onClick={() => setViewLinkJournal(true)}>
            <RowIcon icon={List} />
            <RowText title={t('连接日志')} />
            <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
          </button>
        </SettingGroup>
        {editLaterPresets && createPortal(
          <Dialog title={t('时间选项')} onClose={() => setEditLaterPresets(false)} dragHandleOnly>
            <p className="qn-select-hint">{t('「稍后处理」菜单中的时间，按先后排列。星期几指今天之后最近的一天。')}</p>
            <LaterPresetsEditor presets={laterPresets} onChange={(value) => reportLocalSave(update({ laterPresets: value }))} />
          </Dialog>,
          document.body,
        )}
        {viewLinkJournal && <LinkJournal onClose={() => setViewLinkJournal(false)} />}
        {error && <Note tone="error" message={error} />}
        {native && <TelemetrySettings />}
        <SettingGroup title={t('关于与更新')}
          footnote={t('QingCode 是第三方客户端，与 OpenAI、Anthropic 无隶属关系。Agent 用量计入你自己的账号。')}>
          <div className="qn-setting-row">
            <RowIcon icon={Info} />
            <RowText title="QingCode" />
            {version && <span className="qn-setting-value">{version}</span>}
          </div>
          {native && (
            <button type="button" className="qn-setting-row qn-setting-link" onClick={checkForAppUpdates}>
              <RowIcon icon={Download} />
              <RowText title={t('检查更新')} />
              <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
            </button>
          )}
          {appReleasePages.map(({ source, url }) => (
            <a key={source} className="qn-setting-row qn-setting-link" href={url} target={native ? undefined : '_blank'} rel="noreferrer">
              <RowIcon icon={Download} />
              <RowText title={t('从 {source} 下载', { source: updateSourceLabel(source) })} />
              <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
            </a>
          ))}
          <a className="qn-setting-row qn-setting-link" href={githubRepositoryUrl} target={native ? undefined : '_blank'} rel="noreferrer">
            <RowIcon icon={Globe} />
            <RowText title={t('访问 GitHub')} />
            <ChevronRight className="qn-setting-chevron" size={18} aria-hidden />
          </a>
        </SettingGroup>
      </div>
    </Dialog>
  )
}

function TrafficSummary() {
  const conn = useApp(activeConnection)
  const online = useApp((s) => s.eventsConnected)
  const [version, refresh] = useState(0)
  const [result, setResult] = useState<{ conn: typeof conn; rows: MobileTrafficRow[] }>()
  useEffect(() => {
    if (!conn || !online) return
    let current = true
    void getGateway().rpc<MobileTrafficRow[]>(conn, 'mobile.traffic').then((rows) => {
      if (current && Array.isArray(rows)) setResult({ conn, rows })
    }).catch(() => { /* 旧网关没有流量统计，连接日志仍可使用。 */ })
    return () => { current = false }
  }, [conn, online, version])
  if (!conn || result?.conn !== conn || !result.rows.length) return null
  const labels: Partial<Record<MobileTrafficRow['method'], string>> = {
    'mobile.image.preview': t('图片预览'),
    'mobile.image.thumbnail': t('缩略图请求'),
    'mobile.history.read': t('补读对话'),
    'mobile.history.open': t('打开对话'),
    events: t('事件流'),
  }
  const rows = [...result.rows].sort((a, b) => b.down + b.up - a.down - a.up)
  return (
    <details className="group mb-3 rounded-xl bg-qn-control-soft px-3 py-2 text-sm">
      <summary className="flex min-h-11 list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
        <ChevronRight size={16} aria-hidden className="group-open:rotate-90" />
        {t('本机流量')} · {formatBytes(rows.reduce((n, row) => n + row.up + row.down, 0))}</summary>
      <p className="my-2 text-xs text-qn-muted">{t('当前网关启动以来，本设备的请求和事件正文大小，按压缩后统计，不含网络重传。')}</p>
      <Button disabled={!online} onClick={() => refresh((v) => v + 1)}>{t('刷新')}</Button>
      {rows.map((row) => (
        <div key={row.route + row.method} className="mt-2 break-all tabular-nums">
          {row.route === 'hub' ? 'Hub' : t('局域网')} · {labels[row.method] ?? row.method} × {row.requests}
          <div className="text-xs text-qn-muted">{t('上行 {up} · 下行 {down}', { up: formatBytes(row.up), down: formatBytes(row.down) })}</div>
        </div>
      ))}
    </details>
  )
}

function LinkJournal({ onClose }: { onClose: () => void }) {
  const entries = useSyncExternalStore(subscribeLinkJournal, linkJournalEntries, linkJournalEntries)
  const phases = { connecting: t('建立连接'), connected: t('连接成功'), reconnecting: t('尝试重连'),
    reconnected: t('重连成功'), disconnected: t('连接断开'), failed: t('连接失败') }
  const reasons = { peer_closed: t('对端关闭'), interrupted: t('连接中断'), network_changed: t('网络变化'),
    heartbeat_timeout: t('心跳超时'), background: t('后台休眠'), unauthorized: t('授权失效'), switched: t('主动切换') }
  const routeName = { lan: t('局域网'), hub: 'Hub' }
  return (
    <Dialog title={t('连接日志')} placement="full" onClose={onClose}>
      <div className="qn-compact-actions justify-start pb-3">
        <Button disabled={!entries.length} onClick={(event) => void copyWithFeedback(entries.map((entry) =>
          `${new Date(entry.at).toISOString()} ${entry.route} ${entry.phase} ${entry.elapsedMs}ms ${entry.reason ?? ''}`.trimEnd()
        ).join('\n'), { from: event.currentTarget })}>{t('复制')}</Button>
        <Button disabled={!entries.length} onClick={clearLinkJournal}>{t('清空')}</Button>
      </div>
      <TrafficSummary />
      {!entries.length && <Note message={t('暂无连接日志')} />}
      <ul className="qn-list-group">
        {[...entries].reverse().map((entry, index) => (
          <li className="qn-list-row px-3 py-2 text-sm" key={index}>
            <span className="block">{routeName[entry.route]} · {phases[entry.phase]}{entry.reason && ` · ${reasons[entry.reason]}`}</span>
            <span className="block text-xs text-qn-muted">{new Date(entry.at).toLocaleString()} · {entry.elapsedMs} ms</span>
          </li>
        ))}
      </ul>
    </Dialog>
  )
}
