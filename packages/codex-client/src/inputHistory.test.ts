import { expect, it } from 'vitest'
import { imagePlaceholder } from './attachmentText'
import { inputHistory, stepInputHistory } from './inputHistory'

it('输入历史按范围记录去重的纯文本，保留换行和手输的方括号', () => {
  const file = { name: '一个很长的附件名称用来检查缩短后的占位标记.png' }
  const placeholder = imagePlaceholder(file.name)
  const scope = 'input-history:attachments'
  inputHistory.record(scope, placeholder, [file])
  expect(inputHistory.getEntries(scope)).toEqual([])

  inputHistory.record(scope, '较早的输入', [])
  inputHistory.record(scope, `  第一行 ${placeholder}\n第二行 [手输文字]  `, [file])
  inputHistory.record(scope, '较早的输入', [])
  expect(inputHistory.getEntries(scope)).toEqual(['较早的输入', '  第一行\n第二行 [手输文字]  '])
  expect(inputHistory.getEntries('input-history:other-project')).toEqual([])
})

it('只从空草稿开始浏览，浏览期间新增记录不会改变顺序', () => {
  const entries = ['第二条', '第一条']
  const latest = stepInputHistory(entries, null, '', 'older')!
  const updated = ['第三条', ...entries]
  const older = stepInputHistory(updated, latest.position, latest.text, 'older')!
  expect(older.text).toBe('第一条')
  expect(stepInputHistory(updated, older.position, older.text, 'older')).toEqual(older)
  expect(stepInputHistory(updated, older.position, older.text, 'newer')).toEqual(latest)
  expect(stepInputHistory(updated, latest.position, latest.text, 'newer')).toEqual({ text: '', position: null })
  expect(stepInputHistory(updated, latest.position, '正在编辑\n的草稿', 'older')).toBeNull()
  expect(stepInputHistory(updated, null, '', 'newer')).toBeNull()
})
