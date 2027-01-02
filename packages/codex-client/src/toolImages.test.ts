import { expect, it } from 'vitest'
import { itemViewFromRaw, mergeItemView } from './conversationItems'
import { toolStepName } from './toolSteps'
import { toolImages } from './toolImages'

const PNG = 'iVBORw0KGgoAAAANSUhEUg=='
const view = (raw: Record<string, unknown>, streaming = false) => itemViewFromRaw({ id: 'i', ...raw }, 0, streaming)
const read = (tool: string, args: unknown, status = 'completed') => view({ type: 'dynamicToolCall', tool, arguments: args, status })
const paths = (items: ReturnType<typeof view>[], cwd = '/repo') => toolImages(items, cwd).map((image) => 'path' in image ? image.path : image.src)

it('三种 Agent 读取的图片都给出目标机上的绝对路径，同一文件只列一次', () => {
  expect(paths([
    view({ type: 'imageView', path: '/tmp/shot.png' }),
    read('Read', { file_path: '/repo/a.JPG' }), read('read', { path: 'docs/b.webp' }), read('Read', { file_path: '/repo/a.JPG' }),
  ])).toEqual(['/tmp/shot.png', '/repo/a.JPG', '/repo/docs/b.webp'])
  expect(paths([read('Read', { file_path: 'D:\\repo\\a.png' }), read('Read', { file_path: 'd:/repo/a.png' })], 'D:\\repo')).toHaveLength(1)
})

it('未完成或失败的读取、其他工具、非位图和外部网络路径都不列出', () => {
  expect(paths([
    read('Read', { file_path: '/repo/a.png' }, 'inProgress'), read('Read', { file_path: '/repo/a.png' }, 'failed'),
    read('Grep', { pattern: 'a.png' }), read('Read', { file_path: '/repo/a.svg' }), read('Read', { file_path: '~/a.png' }),
    read('Read', { file_path: '\\\\host\\share\\a.png' }),
  ])).toEqual([])
  expect(paths([read('read', { path: 'a.png' })], '')).toEqual([])
})

it('工具结果里的图片按各自格式取出，外部网址不加载，被略去的只计数', () => {
  const mcp = view({ type: 'mcpToolCall', server: 'browser', tool: 'screenshot', status: 'completed', result: { content: [
    { type: 'text', text: '已截图' }, { type: 'image', data: PNG, mimeType: 'image/png' }, { type: 'image', data: 'x', mimeType: 'image/svg+xml' },
  ] } })
  expect(mcp).toMatchObject({ toolDetails: { result: '已截图', images: [`data:image/png;base64,${PNG}`] } })
  expect(toolImages([mcp])).toEqual([{ key: 'i:0', name: 'screenshot-1.png', src: `data:image/png;base64,${PNG}` }])
  const dynamic = view({ type: 'dynamicToolCall', tool: 'mcp__browser__shot', status: 'completed', contentItems: [
    { type: 'inputImage', imageUrl: 'https://example.com/a.png' }, { type: 'inputImage', imageUrl: 'data:image/jpeg;base64,/9j/' }, { type: 'imageOmitted' },
  ] })
  expect(dynamic).toMatchObject({ toolDetails: { images: ['data:image/jpeg;base64,/9j/'], omittedImages: 1 } })
  expect(toolImages([dynamic])[0]!.name).toBe('shot-1.jpg')
  // 轮次结束时的条目不再带图片，合并后仍保留。
  expect(mergeItemView(dynamic, view({ type: 'dynamicToolCall', tool: 'mcp__browser__shot', status: 'completed', contentItems: [] })))
    .toMatchObject({ toolDetails: { images: ['data:image/jpeg;base64,/9j/'] } })
})

it('Codex 内置的搜索、看图和生成图片显示名称与对象，不再展示原始 JSON', () => {
  const search = view({ type: 'webSearch', query: 'vite 8', action: { type: 'search', query: 'vite 8', queries: ['vite 8', 'vite 8 release'] } })
  expect(search).toMatchObject({ toolDetails: { target: 'vite 8', result: 'vite 8\nvite 8 release' } })
  expect(search.kind === 'other' && toolStepName(search)).toBe('搜索网页')
  expect(view({ type: 'webSearch', query: '', action: { type: 'findInPage', url: 'https://example.com', pattern: 'foo' } }))
    .toMatchObject({ toolDetails: { target: 'https://example.com', args: [['pattern', 'foo']] } })
  const generated = { type: 'imageGeneration', status: 'generating', revisedPrompt: '一只猫', failure: null, savedPath: '/home/u/.codex/cat.png', result: PNG }
  expect(toolImages([view(generated)])).toEqual([{ key: 'i:0', name: 'cat.png', src: `data:image/png;base64,${PNG}` }])
  // 关闭「显示 Agent 查看的图片」后只留生成的图片，它们是 Agent 的产出。
  expect(toolImages([view({ type: 'imageView', path: '/tmp/shot.png' }), view({ ...generated, id: 'g' })], '', false)).toMatchObject([{ name: 'cat.png' }])
  expect(paths([view({ ...generated, result: '' })])).toEqual(['/home/u/.codex/cat.png'])
  expect(view({ ...generated, failure: { message: '额度不足' } })).toMatchObject({ status: 'failed', toolDetails: { result: '额度不足' } })
  expect(view({ ...generated, result: '' }, true)).toMatchObject({ status: 'inProgress' })
})
