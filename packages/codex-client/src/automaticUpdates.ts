import type { UpdateSource } from '../../protocol/src/appUpdates'
import { getLocale, t } from '../../protocol/src/i18n'

export type UpdateCheck = 'startup' | 'periodic'
export type UpdateTrigger = UpdateCheck | 'manual'
export type UpdateIntervalDays = 0.25 | 1 | 3 | 7

export function updateSourceLabel(source: UpdateSource): string {
  return source === 'GitHub' ? source : t('发布镜像')
}

export function updateIntervalOptions() {
  return [
    { value: 0.25, label: t('每 6 小时') },
    { value: 1, label: t('每天') },
    { value: 3, label: t('每三天') },
    { value: 7, label: t('每周') },
  ] as const
}

const day = 24 * 60 * 60 * 1000
const retryDelay = 15 * 60 * 1000
const startupKey = 'qn.updateStartupChecked'
// 继续以天为单位保存，保留旧版明确选择的每天、每三天和每周。
const keys = { startup: 'qn.updates.startup', periodic: 'qn.updates.daily', intervalDays: 'qn.updates.intervalDays' }
const historyKey = 'qn.updates.history'
const listeners = new Set<() => void>()
const manualChecks = new Set<() => void>()
const subscribers = new Set<() => void>()

export function checkForAppUpdates() {
  for (const check of manualChecks) check()
}

export function readUpdateChecks(): Record<UpdateCheck, boolean> & { intervalDays: UpdateIntervalDays } {
  try {
    const days = Number(localStorage.getItem(keys.intervalDays))
    return {
      startup: localStorage.getItem(keys.startup) !== 'off',
      periodic: localStorage.getItem(keys.periodic) !== 'off',
      intervalDays: days === 1 || days === 3 || days === 7 ? days : 0.25,
    }
  } catch {
    // 无法确认用户是否已关闭检查时，不主动联网。
    return { startup: false, periodic: false, intervalDays: 0.25 }
  }
}

export function saveUpdateCheck(...[kind, value]: [UpdateCheck, boolean] | ['intervalDays', UpdateIntervalDays]) {
  try {
    localStorage.setItem(keys[kind], kind === 'intervalDays' ? String(value) : value ? 'on' : 'off')
  } catch {
    return false
  }
  for (const listener of listeners) listener()
  return true
}

function consumeStartupCheck() {
  try {
    // 切换语言等原因重载界面时，不重复检查。
    if (sessionStorage.getItem(startupKey)) return false
    sessionStorage.setItem(startupKey, '1')
    return true
  } catch {
    return true
  }
}

type History = {
  since: number
  retry?: { at: number; trigger: UpdateCheck }
  last?: { at: number; result: 'unknown' | 'failed' | 'retryFailed' | 'current' | 'available'; version?: string }
}

function readHistory(): History {
  try {
    const saved = localStorage.getItem(historyKey)
    if (saved) {
      const history = JSON.parse(saved) as History
      if (Number.isFinite(history?.since)) return history
    }
    // 旧版在请求发出前就写时间，不能据此推断检查成功。
    const legacy = Number(localStorage.getItem('qn.nextUpdateCheck')) - day
    const at = Number(localStorage.getItem('qn.updates.lastAutomatic')) || legacy
    return {
      since: Number(localStorage.getItem('qn.updates.periodicSince')) || Math.max(0, at),
      last: at > 0 ? { at, result: 'unknown' } : undefined,
    }
  } catch {
    return { since: 0 }
  }
}

export function subscribeUpdateStatus(listener: () => void) {
  subscribers.add(listener)
  return () => { subscribers.delete(listener) }
}

let liveStatus: { history: History; checking: boolean } | undefined

export function updateStatusText(): string {
  const { last, since, retry } = liveStatus?.history ?? readHistory()
  const prefs = readUpdateChecks()
  const time = (at: number) => new Date(at).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
    dateStyle: 'short', timeStyle: 'medium',
  })
  const result = last?.result === 'retryFailed' ? t('重试失败')
    : last?.result === 'failed' ? t('检查失败')
    : last?.result === 'available' ? t('QingCode {version} 可更新', { version: last.version ?? '' })
    : last?.result === 'current' ? t('当前已是最新版本。') : t('结果未知')
  const previous = last ? t('上次检查 {time} · {result}', { time: time(last.at), result }) : t('尚未检查更新')
  const next = liveStatus?.checking ? t('正在检查更新…')
    : retry && prefs[retry.trigger] ? t('下次重试 {time}', { time: time(retry.at) })
    : prefs.periodic && since ? t('下次定期检查 {time}', { time: time(since + prefs.intervalDays * day) })
    : prefs.startup ? t('下次启动时检查') : t('自动检查已关闭')
  return previous + '\n' + next
}

// null 表示没有新版，undefined 表示正在下载等原因跳过，抛错才算检查失败。
type Check = (trigger: UpdateTrigger, signal: AbortSignal) => Promise<{ version: string } | null | undefined>

export function scheduleUpdateChecks(events: EventTarget, check: Check) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let active: AbortController | undefined
  const history = readHistory()
  const status = { history, checking: false }

  function publish() {
    status.checking = Boolean(active)
    liveStatus = status
    try {
      const value = JSON.stringify(history)
      if (localStorage.getItem(historyKey) !== value) localStorage.setItem(historyKey, value)
    } catch { /* 写入失败仍可在本次运行中计时。 */ }
    for (const listener of subscribers) listener()
  }

  async function run(trigger: UpdateTrigger, retrying = false) {
    clearTimeout(timer)
    // 用户手动检查可接替尚未返回的后台请求。迟到的结果不再更新界面或计时。
    active?.abort()
    const controller = new AbortController()
    active = controller
    if (trigger !== 'manual') {
      // 在发请求前消费本轮唯一的重试机会，重载或恢复前台也不能再次使用。
      delete history.retry
      history.since = Date.now()
    }
    publish()
    let response
    try {
      response = await check(trigger, controller.signal)
    } catch {
      response = 'failed' as const
    }
    if (controller.signal.aborted) return
    active = undefined
    const now = Date.now()
    if (trigger !== 'manual' && !readUpdateChecks()[trigger]) return schedule()
    if (response !== undefined) {
      history.last = response === 'failed' ? { at: now, result: retrying ? 'retryFailed' : 'failed' }
        : response ? { at: now, result: 'available', version: response.version }
        : { at: now, result: 'current' }
    }
    if (trigger !== 'manual') {
      history.since = now
      if (response === 'failed' && !retrying) history.retry = { at: now + retryDelay, trigger }
    } else if (history.retry && response !== undefined && response !== 'failed') {
      // 手动检查已成功补上失败的检查，避免紧接着再次请求。
      history.since = now
      delete history.retry
    }
    schedule()
  }

  function schedule(startup = false) {
    clearTimeout(timer)
    const prefs = readUpdateChecks()
    const now = Date.now()
    if (!(history.since > 0 && history.since <= now)) history.since = now
    if (!prefs.periodic) history.since = 0
    const retry = history.retry
    if (retry && (!prefs[retry.trigger] || !(retry.at > 0 && retry.at <= now + retryDelay))) delete history.retry
    const next = history.retry?.at ?? (prefs.periodic ? history.since + prefs.intervalDays * day : undefined)
    if (!active) {
      if (startup && prefs.startup) return void run('startup')
      if (next !== undefined && next <= now) return void run(history.retry?.trigger ?? 'periodic', Boolean(history.retry))
      if (next !== undefined) timer = setTimeout(reschedule, next - now)
    }
    publish()
  }

  const manual = () => { void run('manual') }
  const reschedule = () => schedule()
  // 等到本次挂载确定保留后再消费冷启动标记。
  queueMicrotask(() => {
    if (!disposed) schedule(consumeStartupCheck())
  })
  manualChecks.add(manual)
  listeners.add(reschedule)
  events.addEventListener('focus', reschedule)
  events.addEventListener('qn-resume', reschedule)
  return () => {
    disposed = true
    active?.abort()
    if (liveStatus === status) liveStatus = undefined
    clearTimeout(timer)
    manualChecks.delete(manual)
    listeners.delete(reschedule)
    events.removeEventListener('focus', reschedule)
    events.removeEventListener('qn-resume', reschedule)
  }
}
