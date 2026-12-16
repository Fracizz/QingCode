// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { trackTouch, trackTwoFingerTap } from './touch'

let stop: () => void
let visible: boolean
let button: HTMLButtonElement
const run = vi.fn()

beforeEach(() => {
  document.body.innerHTML = '<div class="group/row"><span>标题</span><button>归档</button></div>'
  button = document.querySelector('button')!
  button.addEventListener('click', run)
  visible = false
  button.checkVisibility = () => visible
  stop = trackTouch(document)
})

afterEach(() => {
  stop()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

const tap = (pointerType: string) => {
  document.querySelector('span')!.dispatchEvent(Object.assign(new MouseEvent('pointerdown', { bubbles: true }), { pointerType }))
  visible = true
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
}

it('触屏首次点按只显出按钮，再次点按才执行', () => {
  tap('touch')
  expect(run).not.toHaveBeenCalled()
  expect(document.querySelector('[data-qn-touched]')).toBe(button.parentElement)
  tap('touch')
  expect(run).toHaveBeenCalledOnce()
})

it('换点别处或改用鼠标后收起', () => {
  tap('touch')
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  expect(document.querySelector('[data-qn-touched]')).toBeNull()
  tap('touch')
  document.body.dispatchEvent(Object.assign(new MouseEvent('pointermove', { bubbles: true }), { pointerType: 'mouse' }))
  expect(document.querySelector('[data-qn-touched], [data-qn-touch-input]')).toBeNull()
})

it('鼠标点击不受影响', () => {
  tap('mouse')
  expect(run).toHaveBeenCalledOnce()
})

describe('双指轻点', () => {
  let stopTap: () => void
  const menu = vi.fn()
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('PointerEvent', class extends MouseEvent {})
    stopTap = trackTwoFingerTap(document)
    document.addEventListener('contextmenu', menu)
  })
  afterEach(() => {
    stopTap()
    document.removeEventListener('contextmenu', menu)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  const finger = (type: string, pointerId: number, clientX: number) => document.querySelector('span')!.dispatchEvent(
    Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerType: 'touch', pointerId, isPrimary: pointerId === 1 }))
  const twoFingers = (end = 0) => {
    finger('pointerdown', 1, 10)
    finger('pointerdown', 2, 60)
    if (end) finger('pointermove', 2, 60 + end)
    finger('pointerup', 1, 10)
    finger('pointerup', 2, 60 + end)
  }

  it('补发一次右键菜单事件', () => {
    twoFingers()
    vi.runAllTimers()
    expect(menu).toHaveBeenCalledOnce()
  })

  it('单指点按和双指滑动不触发', () => {
    finger('pointerdown', 1, 10)
    finger('pointerup', 1, 10)
    twoFingers(40)
    vi.runAllTimers()
    expect(menu).not.toHaveBeenCalled()
  })

  it('浏览器已派发右键菜单时不重复', () => {
    twoFingers()
    button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    vi.runAllTimers()
    expect(menu).toHaveBeenCalledOnce()
  })
})
