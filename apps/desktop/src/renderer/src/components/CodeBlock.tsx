import { useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ThemedTokenWithVariants } from 'shiki/core'
import { Check, Copy } from 'lucide-react'
import { t } from '@qn/codex-client'
import { copyText } from '../lib/clipboard'
import { shouldHighlight } from '../lib/highlight'
import { highlightTokens } from '../lib/shiki'

// shiki FontStyle 位标记：1 斜体、2 粗体、4 下划线。颜色交给 .qn-tk 按主题从两个变量里取。
export function tokenStyle(token: ThemedTokenWithVariants): CSSProperties {
  const { dark, light } = token.variants
  const flags = dark?.fontStyle ?? 0
  return {
    '--qn-tk-dark': dark?.color,
    '--qn-tk-light': light?.color,
    fontStyle: flags & 1 ? 'italic' : undefined,
    fontWeight: flags & 2 ? 600 : undefined,
    textDecoration: flags & 4 ? 'underline' : undefined,
  } as CSSProperties
}

/**
 * 代码块（参考 Codex：顶部一行语言名 + 复制，正文语法高亮）。
 * 流式生成中不高亮——每个增量都重算 token 会卡；生成结束后一次性着色。
 */
export function CodeBlock({ code, lang, streaming = false }: { code: string; lang: string | null; streaming?: boolean }) {
  const block = useRef<HTMLDivElement>(null)
  const [tokens, setTokens] = useState<ThemedTokenWithVariants[][] | null>()
  const [copied, setCopied] = useState(false)
  const value = code.replace(/\n$/, '')
  const highlight = !streaming && shouldHighlight(value, lang)

  // 先绑定导出事件，Markdown 解析完的同一帧就可能收到图片导出的请求。
  useLayoutEffect(() => {
    setTokens(undefined)
    const node = block.current
    if (!node || !highlight) return
    let alive = true
    let started = false
    let observer: IntersectionObserver | undefined
    const start = () => {
      if (!alive || started) return
      started = true
      observer?.disconnect()
      void highlightTokens(value, lang).catch(() => null).then((result) => {
        if (alive) setTokens(result)
      })
    }
    // 原文和复制始终可用，接近视口或导出整条回复时才挂载逐个 token 的高亮节点。
    if (typeof IntersectionObserver === 'undefined') start()
    else {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) start()
      }, { root: node.closest('.qn-chat-selection'), rootMargin: '200px' })
      observer.observe(node)
      node.addEventListener('qn-highlight-code', start, { once: true })
    }
    return () => {
      alive = false
      observer?.disconnect()
      node.removeEventListener('qn-highlight-code', start)
    }
  }, [value, lang, highlight])

  const copy = async () => {
    if (!(await copyText(value))) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1400)
  }

  return (
    <div ref={block} data-code-pending={highlight && tokens === undefined || undefined}
      className="group/code my-3 overflow-hidden rounded-lg bg-qn-code">
      <div className="flex h-8 select-none items-center justify-between border-b border-qn-border/70 pl-3.5 pr-1.5 text-ui-sm text-qn-dim">
        <span className="font-mono">{lang ?? 'text'}</span>
        <button
          type="button"
          data-image-skip
          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-qn-muted opacity-70 hover:bg-qn-hover hover:text-qn-text group-hover/code:opacity-100"
          onClick={() => void copy()}
          aria-label={t('复制代码')}
        >
          {copied ? <Check size={13} className="text-qn-ok" /> : <Copy size={13} />}
          {copied ? t('已复制') : t('复制')}
        </button>
      </div>
      <pre className="qn-pre qn-scroll">
        <code>
          {tokens
            ? tokens.map((line, index) => (
                <span key={index} className="block">
                  {line.length === 0
                    ? ' '
                    : line.map((token, i) => (
                        <span key={i} className="qn-tk" style={tokenStyle(token)}>
                          {token.content}
                        </span>
                      ))}
                </span>
              ))
            : value}
        </code>
      </pre>
    </div>
  )
}
