import { getLocale, t } from '@qn/codex-client'
import { NativeRequestError } from './native'
import { useApp } from './store'

const PUSH_PREFERENCE = 'qn-mobile-browser:push-device'
const WAKE_PREFERENCE = 'qn-mobile-browser:wake-lock'

type PushWatch = { targetId: string; agent: string; threadId: string }
export type BrowserPushSettings = {
  deviceId: string
  registration: ServiceWorkerRegistration
  publicKey: Uint8Array<ArrayBuffer>
  subscription: PushSubscription | null
  enabled: boolean
}

let worker: Promise<ServiceWorkerRegistration> | null = null
let pushDevice = ''
let lastViewed: { deviceId: string; watch: PushWatch } | null = null
let watchSaved = ''
let watchInFlight = false
let wakeEnabled = false
let wakeLock: WakeLockSentinel | null = null
let wakeRequest: Promise<void> | null = null

function stored(key: string): string {
  try { return localStorage.getItem(key) ?? '' } catch { return '' }
}

function save(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
  } catch {
    // 存储被禁用时，本次页面仍可使用这些设置。
  }
}

export function browserPushUnavailable(): string | null {
  if (!window.isSecureContext || location.protocol !== 'https:') {
    return document.querySelector('meta[name="qingcode-hub"]') ? t('通过 Hub 接收通知需要使用 HTTPS 网页地址。') : t('网页通知需要 HTTPS 地址')
  }
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone
  if (standalone === false) return t('请从主屏幕打开网页 App 后启用通知')
  if (!navigator.serviceWorker || !('PushManager' in window) || !('Notification' in window)) return t('当前浏览器不支持网页通知')
  return null
}

function startWorker(): Promise<ServiceWorkerRegistration> {
  worker ??= navigator.serviceWorker.register('/web/push-sw.js', { scope: '/web/', updateViaCache: 'none' })
    .then(() => navigator.serviceWorker.ready).catch((err: unknown) => {
      worker = null
      throw err
    })
  return worker
}

async function pushRequest<T>(deviceId: string, method: 'GET' | 'POST' | 'DELETE', body?: object): Promise<T> {
  const response = await fetch('/web/push', {
    method, mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'X-QingCode-Device': deviceId, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok) throw new NativeRequestError(result?.error?.message ?? t('网页通知设置失败'), result?.error?.code ?? 'push')
  return result as T
}

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]{87}$/.test(key)) throw new Error(t('网页通知设置失败'))
  return Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='), (character) => character.charCodeAt(0))
}

export async function readBrowserPushSettings(deviceId: string): Promise<BrowserPushSettings> {
  const [{ publicKey, enabled }, registration] = await Promise.all([
    pushRequest<{ publicKey: string; enabled: boolean }>(deviceId, 'GET'), startWorker(),
  ])
  const key = keyBytes(publicKey)
  let subscription = await registration.pushManager.getSubscription()
  const boundKey = subscription?.options?.applicationServerKey
  if (subscription && boundKey && (boundKey.byteLength !== key.length || new Uint8Array(boundKey).some((byte, index) => key[index] !== byte))) {
    await subscription.unsubscribe()
    subscription = null
  }
  const optedIn = Boolean(enabled && subscription)
  if (optedIn || pushDevice === deviceId) {
    pushDevice = optedIn ? deviceId : ''
    save(PUSH_PREFERENCE, pushDevice)
    syncPushWatch()
  }
  return { deviceId, registration, publicKey: key, subscription, enabled: optedIn }
}

function currentWatch(deviceId: string): PushWatch | undefined {
  const state = useApp.getState()
  if (state.activeId !== deviceId || state.needsRepair[deviceId] || !state.selectedTargetId || !state.selectedThreadId || state.page !== 'chat') return
  return { targetId: state.selectedTargetId, agent: state.selectedAgent, threadId: state.selectedThreadId }
}

function selectedWatch(deviceId: string): PushWatch | undefined {
  const state = useApp.getState()
  if (state.activeId !== deviceId || state.needsRepair[deviceId]) return
  return currentWatch(deviceId) ?? (lastViewed?.deviceId === deviceId ? lastViewed.watch : undefined)
}

export async function setBrowserPushEnabled(settings: BrowserPushSettings, enabled: boolean): Promise<BrowserPushSettings> {
  if (!enabled) {
    await pushRequest(settings.deviceId, 'DELETE')
    pushDevice = ''
    watchSaved = ''
    save(PUSH_PREFERENCE, '')
    await settings.subscription?.unsubscribe().catch(() => undefined)
    return { ...settings, subscription: null, enabled: false }
  }
  // Safari 只在用户操作中允许订阅，必须在等待网络请求之前调用 subscribe。
  const subscription = settings.subscription ?? await settings.registration.pushManager.subscribe({
    userVisibleOnly: true, applicationServerKey: settings.publicKey,
  })
  try {
    const watch = selectedWatch(settings.deviceId)
    await pushRequest(settings.deviceId, 'POST', { subscription: subscription.toJSON(), watch, language: getLocale() })
    pushDevice = settings.deviceId
    watchSaved = watch ? JSON.stringify(watch) : ''
    save(PUSH_PREFERENCE, pushDevice)
    syncPushWatch()
    return { ...settings, subscription, enabled: true }
  } catch (err) {
    if (!settings.subscription) await subscription.unsubscribe().catch(() => undefined)
    throw err
  }
}

function syncPushWatch(): void {
  if (!pushDevice || watchInFlight) return
  const watch = selectedWatch(pushDevice)
  if (!watch) return
  const key = JSON.stringify(watch)
  if (key === watchSaved) return
  const id = pushDevice
  watchInFlight = true
  void pushRequest(id, 'POST', { watch, language: getLocale() }).then(() => {
    if (id === pushDevice) watchSaved = key
  }).catch(() => undefined).finally(() => {
    watchInFlight = false
    const current = selectedWatch(pushDevice)
    // 保存期间如果用户已切换对话，串行提交较新的选择。
    if (current && JSON.stringify(current) !== key) syncPushWatch()
  })
}

export function browserWakeLockAvailable(): boolean {
  return window.isSecureContext && Boolean(navigator.wakeLock)
}

export function browserWakeLockEnabled(): boolean {
  return wakeEnabled
}

async function refreshWakeLock(): Promise<void> {
  if (!wakeEnabled || document.visibilityState !== 'visible') {
    const previous = wakeLock
    wakeLock = null
    await previous?.release().catch(() => undefined)
    return
  }
  if (wakeLock && !wakeLock.released) return
  wakeRequest ??= navigator.wakeLock.request('screen').then(async (lock) => {
    if (!wakeEnabled || document.visibilityState !== 'visible') {
      await lock.release()
      return
    }
    wakeLock = lock
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null }, { once: true })
  }).finally(() => { wakeRequest = null })
  await wakeRequest
}

export async function setBrowserWakeLock(enabled: boolean): Promise<boolean> {
  wakeEnabled = enabled
  try {
    await refreshWakeLock()
  } catch (err) {
    wakeEnabled = false
    throw err
  }
  save(WAKE_PREFERENCE, enabled ? '1' : '')
  return enabled
}

export function startBrowserCapabilities(): void {
  pushDevice = stored(PUSH_PREFERENCE)
  if (!browserPushUnavailable()) {
    useApp.subscribe((current, previous) => {
      if (current.activeId !== previous.activeId || current.selectedThreadId !== previous.selectedThreadId ||
        current.selectedTargetId !== previous.selectedTargetId || current.selectedAgent !== previous.selectedAgent || current.page !== previous.page) {
        const watch = current.activeId ? currentWatch(current.activeId) : undefined
        if (watch && current.activeId) lastViewed = { deviceId: current.activeId, watch }
        syncPushWatch()
      }
    })
    window.addEventListener('online', syncPushWatch)
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncPushWatch() })
  }
  if (browserWakeLockAvailable()) {
    wakeEnabled = stored(WAKE_PREFERENCE) === '1'
    const update = () => { void refreshWakeLock().catch(() => undefined) }
    update()
    document.addEventListener('visibilitychange', update)
    window.addEventListener('pageshow', update)
  }
}
