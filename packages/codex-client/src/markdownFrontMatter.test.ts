import { expect, it } from 'vitest'
import { fenceFrontMatter } from './markdownFrontMatter'

it('开头的 YAML 元数据改成围栏，行数和正文不变', () => {
  expect(fenceFrontMatter('---\nname: demo\ntags:\n  - a\n---\n\n# 标题'))
    .toBe('```yaml\nname: demo\ntags:\n  - a\n```\n\n# 标题')
  expect(fenceFrontMatter('\uFEFF---\r\n标题: 示例\r\n---\r\n正文')).toBe('\uFEFF```yaml\r\n标题: 示例\r\n```\r\n正文')
  expect(fenceFrontMatter('---\nname: demo\n---')).toBe('```yaml\nname: demo\n```')
})

it('元数据里含反引号时加长围栏', () => {
  expect(fenceFrontMatter('---\na: |\n  ```\n---\n')).toBe('````yaml\na: |\n  ```\n````\n')
})

it('分隔线、未闭合的元数据和正文中间的 --- 保持原样', () => {
  for (const content of [
    '---\n\n说明: 分隔线后空一行\n\n---\n', '---\n# 标题\n---\n', '---\n普通段落\n---\n', '---\nhttps://example.com\n---\n',
    '---\nname: demo\n正文', '# 标题\n\n---\nname: demo\n---\n', '',
  ]) expect(fenceFrontMatter(content)).toBe(content)
})
