import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { EditorView } from '@codemirror/view'
import { ClipboardPaste, Copy, ScanText, Scissors } from 'lucide-react'
import { t } from '@qn/codex-client'
import { copyText } from '../lib/clipboard'
import { cn } from '../lib/cn'
import { useTargets } from '../store/targets'
import { floatSurface, MenuItemContent, menuItemClass } from './primitives'

/** 原生输入框，或对话输入框使用的 CodeMirror。两者统一成菜单需要的几个操作。 */
type TextField = {
  element: HTMLElement
  writable: () => boolean
  hasText: () => boolean
  hasSelection: () => boolean
  selectAll: () => void
}
type MenuState = { x: number; y: number; touch: boolean; field: TextField | null; text: string }
type Item = { id: string; label: string; icon: ReactNode; hint: string; disabled: boolean; run: () => void }

const NON_TEXT_INPUT = /^(?:button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/

function textField(target: EventTarget | null): TextField | null {
  // 终端把隐藏的 textarea 移到指针下接收输入，右键仍归终端菜单。
  if (!(target instanceof Element) || target.closest('.xterm')) return null
  const element = target.closest('input, textarea')
  if (element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && !NON_TEXT_INPUT.test(element.type))) {
    return {
      element,
      writable: () => !element.readOnly && !element.disabled,
      hasText: () => element.value !== '',
      // number、email 等类型不提供选区位置，有内容时就允许剪切和复制，由浏览器按实际选区处理。
      hasSelection: () => element.type !== 'password' &&
        (element.selectionStart === null ? element.value !== '' : element.selectionStart !== element.selectionEnd),
      selectAll: () => element.select(),
    }
  }
  // 文件编辑器有自己的菜单，其中包含引用操作。
  const content = target.closest<HTMLElement>('.cm-content')
  const view = content && !content.closest('.qn-editor-host') ? EditorView.findFromDOM(content) : null
  return view && {
    element: view.contentDOM,
    writable: () => !view.state.readOnly && view.contentDOM.isContentEditable,
    hasText: () => view.state.doc.length > 0,
    hasSelection: () => view.state.selection.ranges.some((range) => !range.empty),
    selectAll: () => view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }),
  }
}

/**
 * 输入框与选中文字的右键菜单，触屏长按或双指轻点同样打开。
 * 菜单不取得焦点：行内重命名等输入框失焦即提交，剪切和粘贴也需要作用在原输入框。
 */
export function EditMenu() {
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [active, setActive] = useState(-1)
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const open = (event: MouseEvent, field: TextField | null, text: string) => {
      event.preventDefault()
      setActive(-1)
      setMenu({ x: event.clientX, y: event.clientY, touch: (event as PointerEvent).pointerType === 'touch', field, text })
    }
    // 捕获阶段先于外层列表行、文件树的右键菜单，输入框内只出现编辑菜单。
    const onFieldMenu = (event: MouseEvent) => {
      const field = textField(event.target)
      if (!field) {
        setMenu(null)
        return
      }
      event.stopPropagation()
      // 外层 Radix 触发区另有长按计时，取消后不会再叠出第二个菜单。
      field.element.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerType: 'touch' }))
      if (document.activeElement !== field.element) field.element.focus({ preventScroll: true })
      open(event, field, '')
    }
    // 链接、图片、文件等已有菜单的位置会阻止默认行为，这里只补没有菜单的选中文字。
    const onTextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Node)) return
      const selection = document.getSelection()
      const text = selection?.toString() ?? ''
      if (text.trim() && selection?.getRangeAt(0).intersectsNode(event.target)) open(event, null, text)
    }
    document.addEventListener('contextmenu', onFieldMenu, true)
    document.addEventListener('contextmenu', onTextMenu)
    return () => {
      document.removeEventListener('contextmenu', onFieldMenu, true)
      document.removeEventListener('contextmenu', onTextMenu)
    }
  }, [])

  const field = menu?.field
  const mac = window.qn?.platform === 'darwin'
  const key = (letter: string) => mac ? `⌘${letter}` : `Ctrl+${letter}`
  const selected = !!field?.hasSelection()
  const writable = !!field?.writable()
  const copy: Item = {
    id: 'copy', label: t('复制'), icon: <Copy size={14} />, hint: key('C'), disabled: !!field && !selected,
    run: () => {
      if (field) document.execCommand('copy')
      else if (menu) void copyText(menu.text).then((ok) => { if (!ok) useTargets.setState({ notice: t('复制失败') }) })
    },
  }
  const items: Item[] = !menu ? [] : !field ? [copy] : [
    { id: 'cut', label: t('剪切'), icon: <Scissors size={14} />, hint: key('X'), disabled: !writable || !selected,
      run: () => { document.execCommand('cut') } },
    copy,
    // 由主进程触发真实的粘贴事件，输入框原有的图片、文件粘贴处理照常生效。
    { id: 'paste', label: t('粘贴'), icon: <ClipboardPaste size={14} />, hint: key('V'), disabled: !writable || !window.qn?.paste,
      run: () => { void window.qn.paste?.().catch(() => useTargets.setState({ notice: t('粘贴失败') })) } },
    { id: 'all', label: t('全选'), icon: <ScanText size={14} />, hint: key('A'), disabled: !field.hasText(),
      run: field.selectAll },
  ]
  const choose = (item: Item | undefined) => {
    if (!item || item.disabled) return
    setMenu(null)
    if (field) {
      // 菜单打开期间输入框可能被卸载。
      if (!field.element.isConnected) return
      field.element.focus({ preventScroll: true })
    }
    item.run()
  }

  const onKey = useRef<(event: KeyboardEvent) => void>(() => {})
  useLayoutEffect(() => {
    onKey.current = (event) => {
      const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
      const enabled = items.flatMap((item, index) => item.disabled ? [] : [index])
      if (step && enabled.length) {
        const at = enabled.indexOf(active)
        setActive(enabled[at < 0 ? (step > 0 ? 0 : enabled.length - 1) : (at + step + enabled.length) % enabled.length]!)
      } else if (event.key === 'Enter' && active >= 0) choose(items[active])
      else {
        setMenu(null)
        // 其余按键交给输入框，Esc 只关菜单，不关外层弹窗。
        if (event.key !== 'Escape') return
      }
      event.preventDefault()
      event.stopPropagation()
    }
  })

  useLayoutEffect(() => {
    const element = root.current
    if (!menu || !element) return
    const { width, height } = element.getBoundingClientRect()
    element.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - width - 8))}px`
    element.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - height - 8))}px`

    const close = () => setMenu(null)
    const outside = (event: Event) => {
      if (!element.contains(event.target as Node)) close()
    }
    const keydown = (event: KeyboardEvent) => onKey.current(event)
    // 弹窗把外部按下视为关闭，菜单不在弹窗的 DOM 内，需要拦下。按下时也不让输入框失焦。
    const stop = (event: Event) => event.stopPropagation()
    const keepFocus = (event: Event) => event.preventDefault()
    element.addEventListener('pointerdown', stop)
    element.addEventListener('mousedown', keepFocus)
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('wheel', outside, { capture: true, passive: true })
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('blur', close)
    return () => {
      element.removeEventListener('pointerdown', stop)
      element.removeEventListener('mousedown', keepFocus)
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('wheel', outside, true)
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('blur', close)
    }
  }, [menu])

  if (!menu) return null
  return createPortal(
    <div ref={root} role="menu" aria-label={t('编辑')} className={cn(floatSurface, 'pointer-events-auto fixed z-[70] min-w-40 p-1')}
      style={{ left: menu.x, top: menu.y }} onContextMenu={(event) => event.preventDefault()}>
      {items.map((item, index) => (
        <div key={item.id} role="menuitem" aria-disabled={item.disabled || undefined}
          data-disabled={item.disabled ? '' : undefined} data-highlighted={active === index ? '' : undefined}
          className={cn(menuItemClass, 'text-qn-text', menu.touch && 'min-h-10')}
          onPointerMove={() => setActive(index)} onPointerLeave={() => setActive(-1)} onClick={() => choose(item)}>
          <MenuItemContent icon={item.icon} hint={menu.touch ? undefined : item.hint}>{item.label}</MenuItemContent>
        </div>
      ))}
    </div>,
    document.body,
  )
}
