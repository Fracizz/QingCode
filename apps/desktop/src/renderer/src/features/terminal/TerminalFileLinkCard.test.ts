import { describe, expect, it } from 'vitest'
import { fileLinkCardPosition } from './TerminalFileLinkCard'

describe('fileLinkCardPosition', () => {
  const viewport = { width: 800, height: 600 }
  const card = { width: 300, height: 90 }

  it('默认放在指针下方', () => {
    expect(fileLinkCardPosition({ x: 100, y: 100 }, card, viewport)).toEqual({ left: 84, top: 114 })
  })

  it('下方放不下时翻到上方，并夹在视口内', () => {
    expect(fileLinkCardPosition({ x: 790, y: 560 }, card, viewport)).toEqual({ left: 492, top: 456 })
    expect(fileLinkCardPosition({ x: 2, y: 2 }, card, viewport)).toEqual({ left: 8, top: 16 })
  })
})
