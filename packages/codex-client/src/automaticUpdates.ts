import { t } from '../../protocol/src/i18n'

export type UpdateCheck = 'startup' | 'periodic'
export type UpdateTrigger = UpdateCheck | 'manual'
export type UpdateIntervalDays = 1 | 3 | 7

export function updateIntervalOptions() {
  return [
    { value: 1, label: t('每天') },
    { value: 3, label: t('每三天') },
    { value: 7, label: t('每周') },
  ] as const
}

const day = 24 * 60 * 60 * 1000
const startupKey = 'qn.updateStartupChecked'
// 保留原定时开关的存储键，升级后沿用用户已关闭的选择。
const keys = { startup: 'qn.updates.startup', periodic: 'qn.updates.daily', intervalDays: 'qn.updates.intervalDays' }
const lastKey = 'qn.updates.lastAutomatic'
const sinceKey = 'qn.updates.periodicSince'
const listeners = new Set<() => void>()
const manualChecks = new Set<(trigger: UpdateTrigger) => void>()

export function checkForAppUpdates() {
  for (const check of manualChecks) check('manual')
}

export function readUpdateChecks(): Record<UpdateCheck, boolean> & { intervalDays: UpdateIntervalDays } {
  try {
    const days = Number(localStorage.getItem(keys.intervalDays))
    return {
      startup: localStorage.getItem(keys.startup) !== 'off',
      periodic: localStorage.getItem(keys.periodic) !== 'off',
      intervalDays: days === 3 || days === 7 ? days : 1,
    }
  } catch {
    // 无法确认用户是否已关闭检查时，不主动联网。
    return { startup: false, periodic: false, intervalDays: 1 }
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

export function scheduleUpdateChecks(events: EventTarget, check: (trigger: UpdateTrigger) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let last = 0
  let since = 0
  try {
    last = Number(localStorage.getItem(lastKey))
    since = Number(localStorage.getItem(sinceKey))
    // 原版只保存下次每日检查的时间，首次升级时据此还原计时起点。
    const legacyNext = Number(localStorage.getItem('qn.nextUpdateCheck'))
    if (legacyNext > day && !last && !since) {
      last = since = legacyNext - day
      localStorage.setItem(lastKey, String(last))
      localStorage.setItem(sinceKey, String(since))
    }
    if (legacyNext) localStorage.removeItem('qn.nextUpdateCheck')
  } catch { /* 存储不可用时只在本次运行中计时。 */ }

  function schedule(startup = false) {
    clearTimeout(timer)
    const preferences = readUpdateChecks()
    const now = Date.now()
    const interval = preferences.intervalDays * day
    const previousLast = last
    const previousSince = since
    if (!(last > 0 && last <= now)) last = 0
    if (!(since > 0 && since <= now)) since = now
    since = Math.max(since, last)

    // 只开启动检查时也要跨重启限频。手动检查不读写自动检查时间。
    const launch = startup && preferences.startup && (!last || now - last >= day)
    const due = preferences.periodic && now - since >= interval
    if (launch || due) last = since = now
    if (!preferences.periodic) since = 0
    try {
      if (last !== previousLast) localStorage.setItem(lastKey, String(last))
      if (since !== previousSince) localStorage.setItem(sinceKey, String(since))
    } catch { /* 写入失败仍可在本次运行中计时。 */ }
    if (preferences.periodic) timer = setTimeout(reschedule, since + interval - now)
    if (launch || due) check(launch ? 'startup' : 'periodic')
  }

  const reschedule = () => schedule()
  // 等到本次挂载确定保留后再消费冷启动标记。
  queueMicrotask(() => {
    if (!disposed) schedule(consumeStartupCheck())
  })
  manualChecks.add(check)
  listeners.add(reschedule)
  events.addEventListener('focus', reschedule)
  events.addEventListener('qn-resume', reschedule)
  return () => {
    disposed = true
    clearTimeout(timer)
    manualChecks.delete(check)
    listeners.delete(reschedule)
    events.removeEventListener('focus', reschedule)
    events.removeEventListener('qn-resume', reschedule)
  }
}
