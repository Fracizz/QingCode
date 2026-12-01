import { expect, it } from 'vitest'
import { isWebLink } from './externalLinks'

it('只允许主机名完整的 HTTP(S) 链接交给默认浏览器', () => {
  for (const href of ['https://example.com/guide?q=a%20b#intro', 'HTTP://localhost:3000', 'https://[::1]/']) {
    expect(isWebLink(href)).toBe(true)
  }
  for (const href of ['mailto:a@example.com', 'file:///tmp/a.md', 'javascript:alert(1)', './a.md',
    '//example.com', 'https:///example.com', 'https://', 'https://x.test/\n', 'http://bad host', undefined]) {
    expect(isWebLink(href)).toBe(false)
  }
})
