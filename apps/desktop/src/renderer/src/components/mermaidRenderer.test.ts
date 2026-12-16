// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { canRenderMermaid, standaloneDiagram } from '@qn/codex-client/browser/mermaidRenderer'
import { isMermaidPath, observeMermaid } from '@qn/codex-client/browser/mermaidPreview'

const svg = (content: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -3 120.5 90" style="max-width:10px">${content}</svg>`

it('只识别完整的 Mermaid 文件后缀，拒绝图表配置、外链加载和超大输入', () => {
  expect(isMermaidPath('图.MMD')).toBe(true)
  expect(isMermaidPath('图.mermaid')).toBe(true)
  expect(isMermaidPath('图.mmd.txt')).toBe(false)
  expect(canRenderMermaid('graph LR; A-->B')).toBe(true)
  for (const code of ['---\nconfig: {}\n---\ngraph LR', '%%{init: {}}%%', 'graph LR; click A "url"',
    'graph LR\nA@{img: "https://example.invalid"}', 'graph LR\nclassDef red fill:url(remote)',
    'A'.repeat(33000), 'A\n'.repeat(501)]) expect(canRenderMermaid(code)).toBe(false)
})

it('导出独立图像时保留内部标记引用，清除活动内容，不接受无尺寸或异常尺寸', () => {
  const result = standaloneDiagram(svg('<script>unsafe()</script><image href="https://example.invalid"/><use href="#a" onload="bad()"/>'), 'red')!
  expect(result).toContain('width="121"')
  expect(result).toContain('href="#a"')
  expect(result).not.toMatch(/max-width|script|image href|onload|example.invalid/)
  expect(standaloneDiagram('<svg/>', 'red')).toBeNull()
  expect(standaloneDiagram(svg('').replace('120.5', '999999'), 'red')).toBeNull()
})

it('错误图表回退到源码，随后图表仍能渲染，卸载时淘汰旧结果并清理测量节点', async () => {
  const error = vi.fn()
  const success = vi.fn()
  const cancelled = vi.fn()
  const root = document.documentElement
  const colors = { panel: '#222222', text: '#eeeeee', muted: '#aaaaaa', accent: '#5599ee', 'archive-text': '#ffffff' }
  for (const [name, value] of Object.entries(colors)) root.style.setProperty('--color-qn-' + name, value)
  // jsdom 没有 SVG 排版，饼图用图例宽度决定画布大小。
  Object.defineProperty(SVGElement.prototype, 'getBBox', { configurable: true, value: () => ({ x: 0, y: 0, width: 80, height: 24 }) })
  const stop1 = observeMermaid(document.body, 'graph LR; A[', error)
  const stop2 = observeMermaid(document.body, 'pie title Stats\n "a": 5\n "b": 2', success)
  observeMermaid(document.body, 'graph LR; cancelled', cancelled)()
  try {
    await vi.waitFor(() => expect(success).toHaveBeenCalledWith(expect.stringContaining('data:image/svg+xml')), { timeout: 3500 })
    expect(error).toHaveBeenCalledWith(null)
    expect(cancelled).not.toHaveBeenCalled()
    expect(document.body.childElementCount).toBe(0)
  } finally {
    stop1()
    stop2()
    Reflect.deleteProperty(SVGElement.prototype, 'getBBox')
    for (const name of Object.keys(colors)) root.style.removeProperty('--color-qn-' + name)
  }
})
