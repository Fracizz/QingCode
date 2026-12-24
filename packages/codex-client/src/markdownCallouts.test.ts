import { expect, it } from 'vitest'
import { calloutEndCount, markCallouts, parseCalloutStart } from './markdownCallouts'

it('首尾行换成标记，行数、换行符和标题不变', () => {
  const lines = markCallouts('前文\r\n::: warning 小心 --> 覆盖\r\n正文\r\n:::\r\n后文').split('\r\n')
  expect(lines).toHaveLength(5)
  expect(parseCalloutStart(lines[1]!)).toEqual({ kind: 'warning', title: '小心 --> 覆盖', open: false })
  expect(calloutEndCount(lines[3]!)).toBe(1)
  expect([lines[0], lines[2], lines[4]]).toEqual(['前文', '正文', '后文'])
})

it('识别 details 的展开属性和无空格写法', () => {
  expect(parseCalloutStart(markCallouts('::: details 更多 {open}\n:::').split('\n')[0]!))
    .toEqual({ kind: 'details', title: '更多', open: true })
  expect(parseCalloutStart(markCallouts(':::tip\n:::').split('\n')[0]!)).toEqual({ kind: 'tip', title: '', open: false })
})

it('外层结尾同时结束漏写结尾的内层', () => {
  const lines = markCallouts(':::: info\n::: tip\n正文\n::::').split('\n')
  expect(calloutEndCount(lines[3]!)).toBe(2)
})

it('代码围栏、未知容器和孤立的结尾保留原文', () => {
  for (const content of [
    '```md\n::: tip\n:::\n```', '- ~~~\n  ::: tip\n  ~~~', '    ::: tip', '::: code-group\n正文\n:::', ':::', '::: constructor\n:::', '正文 ::: tip',
  ]) expect(markCallouts(content)).toBe(content)
})
