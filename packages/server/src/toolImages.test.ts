import { expect, it } from 'vitest'
import { dynamicToolCallItem, mcpToolCallItem } from './agentV2'
import { toolContentItems, withoutResultImages } from './toolImages'

const claude = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })
const pi = (data: string) => ({ type: 'image', data, mimeType: 'image/jpeg' })

it('工具结果里的图片随正文下发，格式不受支持的忽略', () => {
  const item = mcpToolCallItem('1', 'mcp__browser__screenshot', {})
  expect(toolContentItems(item, 'ok', [{ type: 'text', text: 'ok' }, claude('AA=='), pi('BB=='),
    { type: 'image', data: 'x', mimeType: 'image/svg+xml' }, { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }])).toEqual([
    { type: 'text', text: 'ok' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,AA==' }, { type: 'inputImage', imageUrl: 'data:image/jpeg;base64,BB==' },
  ])
  expect(toolContentItems(item, 'ok', 'ok')).toEqual([{ type: 'text', text: 'ok' }])
})

it('读取图片文件时只留路径，超出数量或体积的图片只报告数量', () => {
  expect(toolContentItems(dynamicToolCallItem('1', 'Read', { file_path: '/a.PNG' }), '', [claude('AA==')])).toHaveLength(1)
  expect(toolContentItems(dynamicToolCallItem('1', 'read', { path: 'a.webp' }), '', [pi('AA==')])).toHaveLength(1)
  expect(toolContentItems(dynamicToolCallItem('1', 'Read', { file_path: '/a.pdf' }), '', [claude('AA==')])).toHaveLength(2)
  const many = toolContentItems(mcpToolCallItem('1', 'm', {}), '', [claude('A'.repeat(1_600_000)), ...Array.from({ length: 5 }, () => claude('AA=='))])
  expect(many.map((entry) => entry.type)).toEqual(['text', 'imageOmitted', 'inputImage', 'inputImage', 'inputImage', 'inputImage', 'imageOmitted'])
})

it('轮次结束的条目去掉图片，保留正文和其他条目', () => {
  const item = { ...mcpToolCallItem('1', 'm', {}), contentItems: [{ type: 'text', text: 'ok' }, { type: 'inputImage', imageUrl: 'data:' }] }
  const other = { type: 'agentMessage', id: '2', text: 'hi' }
  expect(withoutResultImages([item, other])).toEqual([{ ...item, contentItems: [{ type: 'text', text: 'ok' }] }, other])
})
