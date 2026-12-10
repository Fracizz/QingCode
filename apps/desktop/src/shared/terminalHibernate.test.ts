import { describe, expect, it } from 'vitest'
import { readTerminalHibernate, sanitizeTerminalHibernatePatch, terminalHibernateField, terminalHibernateMinutes } from './terminalHibernate'

describe('终端空闲休眠设置', () => {
  it('缺省 30 分钟，只保存与默认不同的合法值', () => {
    expect(terminalHibernateMinutes({}, 't')).toBe(30)
    expect(terminalHibernateMinutes({ terminalHibernate: { t: 0 } }, 't')).toBe(0)
    expect(terminalHibernateMinutes({ terminalHibernate: { t: 7 } }, 't')).toBe(30)
    expect(sanitizeTerminalHibernatePatch({ a: 0, b: 30, c: 7, d: '15', __proto__x: 15 })).toEqual({ a: 0, b: 30, __proto__x: 15 })
    expect(readTerminalHibernate({ a: 0, b: 30, c: 60 })).toEqual({ a: 0, c: 60 })
    expect(terminalHibernateField(readTerminalHibernate({ b: 30 }))).toEqual({})
  })
})
