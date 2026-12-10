import { existsSync, readFileSync } from 'node:fs'

const file = process.argv[2]
const guide = '见 docs/release-notes/README.md。'
if (!file || !existsSync(file)) {
  console.error(`缺少当前标签的发布说明 ${file ?? ''}。${guide}`)
  process.exit(1)
}

const lines = readFileSync(file, 'utf8').split(/\r?\n/).map((line) => line.trimEnd())

function readDependency(heading, label, independent, dependent) {
  const start = lines.indexOf(heading)
  if (start === -1 || start !== lines.lastIndexOf(heading)) {
    throw new Error(`发布说明须包含一个 ${heading} 章节。`)
  }

  // 放在正文首行，手机切换说明语言时也能先看到兼容要求。
  const declaration = lines.slice(start + 1).find(Boolean) ?? ''
  if (declaration.startsWith(`${label} ${independent}`)) return false
  const prefix = `${label} ${dependent}`
  if (declaration.startsWith(prefix) && /\d+\.\d+\.\d+/.test(declaration.slice(prefix.length))) return true
  throw new Error(`${heading} 须在正文首行声明 Android 与电脑版是否强关联。有强关联时须写出电脑版版本号。`)
}

try {
  const zh = readDependency('## 中文', '**Android 与电脑版兼容性**', '无强关联。', '有强关联。')
  const en = readDependency('## English', '**Android desktop compatibility**', 'No strong dependency.', 'Strong dependency.')
  if (zh !== en) throw new Error('发布说明的中英文 Android 兼容性结论须一致。')
} catch (error) {
  console.error(`${file} ${error.message}${guide}`)
  process.exitCode = 1
}
