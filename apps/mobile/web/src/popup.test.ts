import { describe, expect, it } from 'vitest'
import { actionBarPosition, popupPosition } from './popup'

const bounds = { left: 8, top: 40, right: 382, bottom: 840 }
const panel = { width: 220, height: 200 }

describe('popupPosition', () => {
  it('opens below the anchor and lines up with its nearer side', () => {
    expect(popupPosition({ left: 20, top: 100, right: 200, bottom: 140 }, panel, bounds)).toEqual({ left: 20, top: 146, origin: 'top left' })
    expect(popupPosition({ left: 200, top: 100, right: 370, bottom: 140 }, panel, bounds)).toEqual({ left: 150, top: 146, origin: 'top right' })
  })

  it('opens above an anchor near the bottom, such as the send button', () => {
    expect(popupPosition({ left: 330, top: 780, right: 366, bottom: 816 }, panel, bounds)).toEqual({ left: 146, top: 574, origin: 'bottom right' })
  })

  it('stays near the finger beside a row wider than the menu', () => {
    const row = { left: 20, top: 100, right: 370, bottom: 144 }
    expect(popupPosition(row, panel, bounds, { x: 60, y: 120 }).left).toBe(20)
    expect(popupPosition(row, panel, bounds, { x: 190, y: 120 }).left).toBe(80)
    expect(popupPosition(row, panel, bounds, { x: 360, y: 120 }).left).toBe(150)
  })

  it('follows the finger when a message fills the screen', () => {
    const tall = { left: 100, top: -500, right: 374, bottom: 1200 }
    expect(popupPosition(tall, panel, bounds, { x: 200, y: 300 }).top).toBe(306)
    expect(popupPosition(tall, panel, bounds, { x: 200, y: 830 }).top).toBe(640)
  })

  it('never leaves the bounds, even when it is larger than they are', () => {
    const wide = popupPosition({ left: 0, top: 50, right: 30, bottom: 80 }, { width: 500, height: 900 }, bounds)
    expect(wide).toMatchObject({ left: 8, top: 40 })
  })
})

describe('actionBarPosition', () => {
  const bar = { width: 300, height: 48 }
  it('centers above the pressed line and flips below it near the top', () => {
    expect(actionBarPosition({ x: 195, y: 500 }, bar, bounds)).toMatchObject({ left: 45, top: 426 })
    expect(actionBarPosition({ x: 15, y: 54 }, bar, bounds)).toEqual({ left: 8, top: 80, origin: '7px top' })
  })

  it('keeps both pages inside the right safe area', () => {
    expect(actionBarPosition({ x: 374, y: 830 }, bar, bounds).left).toBe(82)
    expect(actionBarPosition({ x: 374, y: 830 }, { ...bar, width: 210 }, bounds).left).toBe(172)
  })
})

it('places the action bar below both handles when the first line is near the top', () => {
  const position = actionBarPosition({ x: 120, y: 65 }, { width: 200, height: 48 }, bounds, { top: 54, bottom: 128 })
  expect(position.top).toBeGreaterThanOrEqual(128 + 20)
})
