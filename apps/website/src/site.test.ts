import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pages, stalePages } from './build.mjs'
import en from './en.mjs'
import zh from './zh.mjs'

const root = resolve(import.meta.dirname, '..')
const html = pages()

// Reduces a dictionary to its structure: keys, list lengths, and value types.
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)]))
  return typeof value
}

describe('website', () => {
  it('has the generated pages committed', () => {
    expect(stalePages()).toEqual([])
  })

  it('covers the same content in both languages', () => {
    expect(shape(zh)).toEqual(shape(en))
  })

  it('leaves no Chinese on the English page except the language link', () => {
    const text = html['index.html'].replaceAll('>中文<', '><').replaceAll(en.other.label, '')
    expect(text.match(/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/g)).toBeNull()
  })

  it.each(Object.entries(html))('%s links only to existing files and anchors', (_, page) => {
    const refs = [...page.matchAll(/(?:href|src)="([^"]+)"/g)].map(match => match[1]!)
    for (const ref of refs.filter(item => item.startsWith('#'))) expect(page).toContain(`id="${ref.slice(1)}"`)
    for (const ref of refs.filter(item => item.startsWith('/'))) {
      const path = ref.replace(/\?.*$/, '').replace(/\/$/, '/index.html')
      expect(existsSync(resolve(root, `public${path}`)), ref).toBe(true)
    }
    for (const ref of refs.filter(item => item.startsWith('https://github.com/Fracizz/QingCode/blob/master/'))) {
      const path = decodeURI(ref.split('/blob/master/')[1]!.replace(/#.*$/, ''))
      expect(existsSync(resolve(root, '../..', path)), ref).toBe(true)
    }
  })

  it('keeps the Chinese Hub prompt in sync with the Cloudflare guide', () => {
    const guide = readFileSync(resolve(root, '../hub/cloudflare.md'), 'utf8').replaceAll('\r\n', '\n')
    expect(zh.hub.prompt).toBe(/```text\n([\s\S]*?)\n```/.exec(guide)![1])
  })
})
