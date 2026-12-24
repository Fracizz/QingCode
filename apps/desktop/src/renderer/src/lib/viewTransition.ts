import { flushSync } from 'react-dom'
import { cssEase, MOTION_SHORT, motionEnabled } from './motion'

/**
 * 布局级转场（侧栏、停靠栏、设置页）用 View Transitions：浏览器先截取新旧画面再在合成层做动画，
 * 动画期间不逐帧重排对话区。kind 写到 <html data-qn-vt>，styles.css 只在对应转场期间给分区命名。
 *
 * 截图转场期间页面收不到点击。content（对话、文件、定时任务之间切换）因此不截图：
 * 立即更新，再让新出现的分区淡入，期间可以照常操作。
 */
export type LayoutTransitionKind = 'content' | 'layout' | 'view' | 'dock' | 'side-chat' | 'terminal' | 'settings-open' | 'settings-close'

let active: ViewTransition | null = null
let applyingLayout = false

const visible = (selector: string) => new Set([...document.querySelectorAll<HTMLElement>(selector)].filter((node) => node.getClientRects().length > 0))
const panels = '.qn-vt-sidebar, .qn-vt-dock-files, .qn-vt-dock-tool, .qn-vt-side-chat, .qn-vt-terminal'
const contents = '.qn-vt-content, .qn-vt-dock'

function switchContent(update: () => void): void {
  active?.skipTransition()
  const before = visible(contents)
  applyingLayout = true
  try {
    update()
  } finally {
    applyingLayout = false
  }
  // React 在本次事件结束时提交，下一帧绘制前新内容已在页面上，不会先闪一帧。
  requestAnimationFrame(() => {
    for (const node of visible(contents)) {
      if (!before.has(node)) node.animate({ opacity: [0, 1] }, { duration: MOTION_SHORT, easing: cssEase('--qn-ease-out') })
    }
  })
}

export function transitionLayout(kind: LayoutTransitionKind, update: () => void): void {
  const root = typeof document === 'undefined' ? null : document.documentElement
  // 拖动分隔条时逐帧改宽度，不能每次都截图。
  if (applyingLayout || !root || !motionEnabled() || document.body.classList.contains('qn-resizing')) {
    update()
    return
  }
  if (kind === 'content') {
    switchContent(update)
    return
  }
  if (typeof document.startViewTransition !== 'function') {
    update()
    return
  }
  // 连续切换时直接结束上一段，避免两段转场的命名互相干扰。
  active?.skipTransition()
  root.dataset.qnVt = kind
  delete root.dataset.qnVtClosing
  const shown = visible(panels).size
  // 回调在浏览器截取旧画面后异步执行，flushSync 让 React 在回调内同步提交新布局。
  const transition = document.startViewTransition(() => {
    // 一次布局操作可调用多个面板自己的开关，共用同一组截图。
    applyingLayout = true
    try {
      flushSync(update)
      // 有面板收起时整段用较短的时长。设置页打开会盖住其他面板，不能按数量判断。
      if (kind === 'settings-close' || (kind !== 'settings-open' && visible(panels).size < shown)) root.dataset.qnVtClosing = ''
    } finally {
      applyingLayout = false
    }
  })
  active = transition
  // 转场期间的点击落不到控件上，按下时直接到终态，下一次点击立即有效。
  const skip = () => transition.skipTransition()
  window.addEventListener('pointerdown', skip, { capture: true, once: true })
  // 更新回调抛错时转场会跳过，错误只进 Promise，这里打印出来避免静默丢失。
  transition.updateCallbackDone.catch((error: unknown) => console.error('[renderer] 布局转场更新失败', error)) // i18n-ignore: 控制台日志
  const cleanup = () => {
    window.removeEventListener('pointerdown', skip, { capture: true })
    if (active !== transition) return
    active = null
    delete root.dataset.qnVt
    delete root.dataset.qnVtClosing
  }
  transition.finished.then(cleanup, cleanup)
}
