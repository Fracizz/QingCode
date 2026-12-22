import { expect, it } from 'vitest'
import { replyListFiles } from './replyFiles'

it('清单限定到当前段落，重名文件分别按目录解析，保留已有的项目路径', () => {
  const text = ['文件在 `docs/internal/reports/` 下：', '', '- `report.md`', '- `assets/flow.svg`',
    '- `docs/internal/reports/report.html`', '', '另一个段落', '- `other.md`',
    'Files in `out/`:', '1. `report.md`'].join('\r\n')
  expect([...replyListFiles(text, '/repo')]).toEqual([
    [3, '/repo/docs/internal/reports/report.md'], [4, '/repo/docs/internal/reports/assets/flow.svg'],
    [5, '/repo/docs/internal/reports/report.html'], [10, '/repo/out/report.md'],
  ])
})

it('跳过围栏示例、外部路径、网址、显式链接、非清单文件', () => {
  const text = ['~~~md', '文件在 `out/` 下：', '- `report.md`', '~~~',
    '文件在 `/repo-other/` 下：', '- `other.md`', '文件在 `https://example.com/` 下：', '- `net.md`',
    '文件在 `out/` 下：', '- `../a.svg`', '- `https://test.com/b.svg`', '- [`a.md`](b.md)',
    '请看 `out/a.md`'].join('\n')
  expect([...replyListFiles(text, '/repo')]).toEqual([])
})
