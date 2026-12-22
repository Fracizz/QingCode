// Codex 异步提问的选项只有文字，推荐项有时只写在题目里（如「我推荐「业务管家」」）。
// 只认「推荐」后面紧跟选项原文的写法，不按选项顺序猜测。

const MARKED = /[(（]\s*(?:推荐|recommended)\s*[)）]/i
const RECOMMEND = /推荐|\brecommend(?:ed|ing)?\b/gi
const NEGATED = /(?:不|不太|未|是否|\bnot|n['’]t|\bnever)\s*$/i
const FILLER = /^(?:你|您)?(?:先|优先|直接)?(?:选择|选用|使用|采用|选项|方案|选|用|的是|是|为)?(?:\s*(?:option|is|using|to use|going with)\b)*[\s:：]*/i
const OPEN_QUOTE = /^[\s「『“"'‘`*【]+/
const JOINER = /^[」』”"'’`*】\s]*(?:、|,|，|和|与|及|或|还是|and\b|or\b)\s*/i

/** 返回题目明确推荐的选项；选项已自带标记、单选题提到多个推荐或无法确定时返回空数组。 */
export function recommendedOptions(question: string, labels: readonly string[], multiSelect: boolean): string[] {
  if (labels.some((label) => MARKED.test(label))) return []
  // 长的先匹配，避免「只改电脑」抢先匹配「只改电脑和手机」。
  const candidates = [...labels].sort((a, b) => b.length - a.length)
  const found = new Set<string>()
  for (const match of question.matchAll(RECOMMEND)) {
    if (NEGATED.test(question.slice(0, match.index))) continue
    let rest = question.slice(match.index + match[0].length).trimStart().replace(FILLER, '')
    for (;;) {
      rest = rest.replace(OPEN_QUOTE, '')
      const label = candidates.find((item) => rest.startsWith(item) && !(/\w$/.test(item) && /^\w/.test(rest.slice(item.length))))
      if (!label) break
      found.add(label)
      rest = rest.slice(label.length)
      const joiner = JOINER.exec(rest)
      if (!joiner) break
      rest = rest.slice(joiner[0].length)
    }
  }
  return found.size > 1 && !multiSelect ? [] : [...found]
}
