// Renders the English and Chinese home pages into public/. No dependencies.
// `node apps/website/src/build.mjs` writes the pages, `--check` only reports stale ones.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import en from './en.mjs'
import { render } from './render.mjs'
import zh from './zh.mjs'

const file = path => fileURLToPath(new URL(`../public/${path}`, import.meta.url))

export function pages() {
  const hash = createHash('sha256')
  // Normalize line endings so that Windows checkouts produce the same version.
  for (const name of ['styles.css', 'app.js']) hash.update(readFileSync(file(name), 'utf8').replaceAll('\r\n', '\n'))
  const version = hash.digest('hex').slice(0, 8)
  return { 'index.html': render(en, version), 'zh/index.html': render(zh, version) }
}

export function stalePages() {
  return Object.entries(pages()).filter(([path, html]) => {
    try {
      return readFileSync(file(path), 'utf8').replaceAll('\r\n', '\n') !== html
    } catch {
      return true
    }
  }).map(([path]) => path)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const stale = stalePages()
    if (stale.length) {
      console.error(`Out of date: ${stale.join(', ')}. Run node apps/website/src/build.mjs`)
      process.exitCode = 1
    }
  } else {
    for (const [path, html] of Object.entries(pages())) {
      mkdirSync(dirname(file(path)), { recursive: true })
      writeFileSync(file(path), html)
      console.log(`public/${path}`)
    }
  }
}
