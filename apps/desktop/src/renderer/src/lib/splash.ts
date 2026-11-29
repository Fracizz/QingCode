// 进场页（index.html 里的 #qn-splash）的时序与 DOM 控制。

import { t } from '@qn/codex-client'
import { SPLASH_LEAVE_EVENT } from './theme'

const SPLASH_MIN_VISIBLE_MS = 750
/** 与 index.html 中的 --qn-splash-fade 一致。 */
const SPLASH_FADE_MS = 750
const SPLASH_REDUCED_FADE_MS = 500
/** 后台迟迟不就绪也不能把用户挡在进场页外。 */
export const SPLASH_MAX_WAIT_MS = 8000

export type BootPhase = 'starting' | 'backend' | 'targets' | 'ready'

const PHASE_TEXT: Record<BootPhase, string> = {
  starting: t('正在启动'),
  backend: t('正在连接后台服务…'),
  targets: t('正在加载连接与项目…'),
  ready: t('准备就绪'),
}

export function bootPhaseText(phase: BootPhase): string {
  return PHASE_TEXT[phase]
}

const SPLASH_ID = 'qn-splash'
let splashStartedAt = 0

function splashElement(): HTMLElement | null {
  return typeof document === 'undefined' ? null : document.getElementById(SPLASH_ID)
}

export function setSplashStatus(phase: BootPhase): void {
  const status = typeof document === 'undefined' ? null : document.getElementById('qn-splash-status')
  if (status) status.textContent = bootPhaseText(phase)
}

/** index.html 的静态文字是中文，脚本加载后按当前语言改写。 */
export function localizeSplash(): void {
  const splash = splashElement()
  if (!splash) return
  splashStartedAt = performance.now()
  splash.setAttribute('aria-label', t('QingCode Next 正在启动'))
  const tagline = splash.querySelector('.qn-splash__tagline')
  if (tagline) tagline.textContent = t('远程 CODEX · CLAUDE · PI 编程工作台')
  setSplashStatus('starting')
}

export function setSplashFooter(text: string): void {
  const foot = typeof document === 'undefined' ? null : document.getElementById('qn-splash-foot')
  if (foot) foot.textContent = text
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

let dismissing: Promise<void> | null = null

/**
 * 标记就绪，在满足最短展示时间后淡出并移除进场页。
 * onLeave 在淡出开始时调用（主界面此时开始入场动画）；重复调用不会重复淡出，后来者的 onLeave 在淡出完成后补调。
 */
export function dismissSplash(onLeave?: () => void): Promise<void> {
  if (dismissing) {
    // 热更新或 StrictMode 重新挂载时，新组件也要拿到"已入场"的回调，否则主界面会停在透明态。
    if (onLeave) void dismissing.then(onLeave)
    return dismissing
  }
  const el = splashElement()
  if (!el) {
    onLeave?.()
    dismissing = Promise.resolve()
    return dismissing
  }
  const reducedMotion = prefersReducedMotion()
  // 进场页先于 React 绘制，优先从首帧内容绘制起算。
  const startedAt = performance.getEntriesByName?.('first-contentful-paint', 'paint')[0]?.startTime ?? splashStartedAt
  const delay = reducedMotion || window.qn?.isSmoke ? 0 : Math.max(0, SPLASH_MIN_VISIBLE_MS - (performance.now() - startedAt))
  setSplashStatus('ready')
  el.classList.add('qn-splash--ready')

  dismissing = new Promise<void>((resolve) => {
    window.setTimeout(() => {
      el.classList.add('qn-splash--leave')
      window.dispatchEvent(new Event(SPLASH_LEAVE_EVENT))
      onLeave?.()
      window.setTimeout(() => {
        el.remove()
        resolve()
      }, (reducedMotion ? SPLASH_REDUCED_FADE_MS : SPLASH_FADE_MS) + 40)
    }, delay)
  })
  return dismissing
}
