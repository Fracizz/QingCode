// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { readBrowserDesktops, saveBrowserDesktops } from './browserDesktops'

afterEach(() => localStorage.clear())

it('keeps existing shortcuts and persists nicknames and the chosen order without mixing credentials', () => {
  localStorage.setItem('qn-mobile-browser:desktop-links', JSON.stringify([
    'https://a.example.com', { link: 'https://a.example.com/web', name: 'duplicate' },
    { link: 'http://b.example.com/web/', name: '  工作  ' }, null, location.origin,
    'https://c.example.com/?code=test', { link: 'https://user:pw@d.example.com' },
  ]))
  const shortcuts = readBrowserDesktops()
  expect(shortcuts).toEqual([
    { link: 'https://a.example.com/web/', name: '' },
    { link: 'http://b.example.com/web/', name: '工作' },
  ])
  saveBrowserDesktops(shortcuts.reverse())
  expect(readBrowserDesktops()).toEqual(shortcuts)
})
