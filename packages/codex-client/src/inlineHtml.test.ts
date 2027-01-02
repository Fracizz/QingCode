import { expect, it } from 'vitest'
import { INLINE_HTML_HEIGHT, inlineHtmlHeightFollower, parseInlineHtmlReference } from './inlineHtml'

it('识别内联链接和 visualize 引用，其他 HTML 链接保持原样', () => {
  expect(parseInlineHtmlReference('[安装界面](</tmp/a b/页面.html> "inline")')).toEqual({ path: '/tmp/a b/页面.html', title: '安装界面' })
  expect(parseInlineHtmlReference('[x](/tmp/a%20b.html "inline")')).toEqual({ path: '/tmp/a b.html', title: 'x' })
  expect(parseInlineHtmlReference('[](<C:/Temp/p.html> "inline")')).toEqual({ path: 'C:/Temp/p.html' })
  expect(parseInlineHtmlReference('\uE200visualize\uE202{"path":"/tmp/a.html","title":"图"}\uE201')).toEqual({ path: '/tmp/a.html', title: '图' })
  for (const text of ['[x](/tmp/a.html)', '[x](a.html "inline")', '[x](/tmp/a.txt "inline")', '见 [x](/tmp/a.html "inline")']) {
    expect(parseInlineHtmlReference(text)).toBeNull()
  }
})

it('自动读取不访问网络共享路径', () => {
  for (const path of ['//host/share/a.html', '\\\\host\\share\\a.html', '/\\host/a.html']) {
    expect(parseInlineHtmlReference(`[x](<${path}> "inline")`)).toBeNull()
  }
  expect(parseInlineHtmlReference('[x](/%5Chost/a.html "inline")')).toBeNull()
  expect(parseInlineHtmlReference(`\uE200visualize\uE202${JSON.stringify({ path: '\\\\host\\share\\a.html' })}\uE201`)).toBeNull()
})

it('高度跟随内容并限制范围，页面追着框架变高时停止', () => {
  const follow = inlineHtmlHeightFollower()
  expect(follow(10, 0)).toBe(INLINE_HTML_HEIGHT.min)
  expect(follow(300.2, 10)).toBe(301)
  expect(follow(120, 20)).toBe(120)
  expect(follow(1e9, 30)).toBe(INLINE_HTML_HEIGHT.max)

  const chase = inlineHtmlHeightFollower()
  let height = chase(200, 0)
  for (let i = 1; i < 100; i++) height = chase(height + 16, i * 16)
  expect(height).toBe(200)
  // 用户逐次展开同样高的内容不受影响。
  const clicks = inlineHtmlHeightFollower()
  height = clicks(200, 0)
  for (let i = 1; i <= 30; i++) height = clicks(height + 24, i * 1000)
  expect(height).toBe(200 + 30 * 24)
})
