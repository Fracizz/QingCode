/** 首行紧跟「键:」才算元数据，避免误伤用 --- 开头的分隔线。 */
const FRONT_MATTER = /^(\uFEFF?)---[ \t]*(\r?\n)(?=[^\s:#-][^:\r\n]*:(?:[ \t\r\n]|$))((?:[^\n]*\n)*?)---[ \t]*(?=\r?\n|$)/

/**
 * 把文件开头的 YAML 元数据改写成 yaml 围栏。Markdown 会把它解析成分隔线加二级标题，整段元数据变成大标题。
 * 只替换首尾两行，总行数不变，预览里的源码行号仍然准确。
 */
export function fenceFrontMatter(content: string): string {
  return content.replace(FRONT_MATTER, (_match, bom: string, newline: string, body: string) => {
    const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length))
    const fence = '`'.repeat(longest + 1)
    return `${bom}${fence}yaml${newline}${body}${fence}`
  })
}
