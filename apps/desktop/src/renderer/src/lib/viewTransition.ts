import { flushSync } from 'react-dom'
import { motionEnabled } from './motion'

/**
 * 布局级转场（侧栏、停靠栏、设置页）用 View Transitions：浏览器先截取新旧画面再在合成层做动画，
 * 动画期间不逐帧重排对话区。kind 写到 <html data-qn-vt>，styles.css 只在对应转场期间给分区命名。
 */
export type LayoutTransitionKind = 'layout' | 'view' | 'dock' | 'side-chat' | 'terminal' | 'settings-open' | 'settings-close'

let active: ViewTransition | null = null
let applyingLayout = false

export function transitionLayout(kind: LayoutTransitionKind, update: () => void): void {
  const root = typeof document === 'undefined' ? null : document.documentElement
  // 拖动分隔条时逐帧改宽度，不能每次都截图。
  if (applyingLayout || !root || typeof document.startViewTransition !== 'function' || !motionEnabled() || document.body.classList.contains('qn-resizing')) {
    update()
    return
  }
  // 连续切换时直接结束上一段，避免两段转场的命名互相干扰。
  active?.skipTransition()
  root.dataset.qnVt = kind
  // 回调在浏览器截取旧画面后异步执行，flushSync 让 React 在回调内同步提交新布局。
  const transition = document.startViewTransition(() => {
    // 一次布局操作可调用多个面板自己的开关，共用同一组截图。
    applyingLayout = true
    try {
      flushSync(update)
    } finally {
      applyingLayout = false
    }
  })
  active = transition
  // 更新回调抛错时转场会跳过，错误只进 Promise，这里打印出来避免静默丢失。
  transition.updateCallbackDone.catch((error: unknown) => console.error('[renderer] 布局转场更新失败', error)) // i18n-ignore: 控制台日志
  const cleanup = () => {
    if (active !== transition) return
    active = null
    delete root.dataset.qnVt
  }
  transition.finished.then(cleanup, cleanup)
}
