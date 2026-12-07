// 技能直接以 `/名字` 文本显示在输入框里，发送时再拆成 skill 输入（纯逻辑，桌面与手机共用）。

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

type SkillPrefix = '/' | '$'

function tokenPattern(name: string, prefix: SkillPrefix = '/'): RegExp {
  // 前面是开头或空白，后面是空白或结尾，才算完整的技能标记，避免误吞路径里的片段。
  return new RegExp(`(^|\\s)${escapeRegExp(prefix + name)}(?:[ \\t]+|(?=\\s)|$)`)
}

/**
 * 用技能标记替换 [start, end) 这段输入，左右与正文隔开。
 * 返回新文本和光标位置（落在标记后的空格之后，可直接继续输入）。
 */
export function insertSkillToken(value: string, start: number, end: number, name: string): { text: string; caret: number } {
  const left = value.slice(0, start)
  const right = value.slice(end).replace(/^[ \t]+/, '')
  const before = left && !/\s$/.test(left) ? ' ' : ''
  const head = `${left}${before}/${name} `
  return { text: head + right, caret: head.length }
}

export function hasSkillToken(text: string, name: string, prefix: SkillPrefix = '/'): boolean {
  return Boolean(name) && tokenPattern(name, prefix).test(text)
}

/** 标出技能名，分隔空白保留在标记外，拼接后仍是原文。 */
export function splitSkillTokens(text: string, skills: readonly { name: string }[], includeDollar = false): { text: string; skill: boolean }[] {
  const tokens = new Set(skills.filter((skill) => skill.name).flatMap(({ name }) => includeDollar ? [`/${name}`, `$${name}`] : [`/${name}`]))
  const parts: { text: string; skill: boolean }[] = []
  let offset = 0
  if (tokens.size) {
    for (const { 0: token, index } of text.matchAll(/\S+/g)) {
      if (!tokens.has(token)) continue
      if (offset < index) parts.push({ text: text.slice(offset, index), skill: false })
      parts.push({ text: token, skill: true })
      offset = index + token.length
    }
  }
  if (offset < text.length) parts.push({ text: text.slice(offset), skill: false })
  return parts
}

type ComposerToken = { text: string; kind: 'attachment' | 'skill' | 'text' }

export function splitComposerTokens(text: string, attachments: RegExp | null, skills: readonly { name: string }[], includeDollar = false) {
  const segments = attachments ? text.split(attachments) : [text]
  return segments.flatMap<ComposerToken>((part, index) => {
    if (index % 2) return [{ text: part, kind: 'attachment' }]
    const tokens = splitSkillTokens(part, skills, includeDollar)
    return tokens.map(({ text, skill }, position) => {
      // 拆开附件之后仍按完整草稿里的分隔符识别技能，紧挨着附件的片段不视作技能。
      const touchesAttachment = (index > 0 && position === 0) || (index < segments.length - 1 && position === tokens.length - 1)
      return { text, kind: skill && !touchesAttachment ? 'skill' : 'text' }
    })
  })
}

/**
 * 找出正文里仍保留的已选技能并移除对应标记；用户手动删掉标记的技能不再发送。
 * 没有技能标记时正文原样返回。
 */
export function takeSkillTokens<T extends { name: string }>(text: string, picked: readonly T[]): { text: string; skills: T[] } {
  const skills: T[] = []
  const seen = new Set<string>()
  let body = text
  for (const skill of picked) {
    if (!skill.name || seen.has(skill.name)) continue
    const pattern = tokenPattern(skill.name)
    if (!pattern.test(body)) continue
    seen.add(skill.name)
    skills.push(skill)
    // 同一技能写了多次也只发送一次，标记全部移除。
    while (pattern.test(body)) body = body.replace(pattern, '$1')
  }
  return { text: skills.length ? body.trim() : text, skills }
}
