import { useRef, useState, type RefObject } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { getLocale, t } from '@qn/codex-client'
import englishGuide from '../../../../../../../HELP.md?raw'
import chineseGuide from '../../../../../../../帮助文档.md?raw' // i18n-ignore: 仓库文件路径
import { Modal } from '../../components/ui'
import { addHeadingIds } from '../../lib/markdownHeadings'

const repositoryDocs = 'https://github.com/Fracizz/QingCode/blob/next/'
const linkClass = 'text-qn-accent underline-offset-2 hover:underline focus-visible:underline'
const guides = { zh: chineseGuide, en: englishGuide }
const chineseGuidePath = './帮助文档.md' // i18n-ignore: 仓库文件路径

export function HelpDialog({ trigger, onClose }: {
  trigger: RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  const [locale, setLocale] = useState(getLocale)
  const content = useRef<HTMLDivElement>(null)

  return (
    <Modal title={t('帮助文档')} width="max-w-3xl" onClose={onClose}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        trigger.current?.focus()
      }}>
      <div ref={content} lang={locale === 'zh' ? 'zh-CN' : 'en'} tabIndex={-1}
        className="qn-markdown wrap-break-word leading-relaxed text-qn-text outline-none">
        <ReactMarkdown skipHtml disallowedElements={['h1']} remarkPlugins={[remarkGfm]} rehypePlugins={[addHeadingIds]}
          components={{
            a: ({ href, children }) => {
              if (!href) return children
              // 文档目录只在弹窗内滚动，避免改变应用窗口的地址。
              if (href.startsWith('#')) {
                return <a href={href} className={linkClass} onClick={(event) => {
                  event.preventDefault()
                  const id = decodeURIComponent(href.slice(1))
                  const heading = [...(content.current?.querySelectorAll<HTMLElement>('[id]') ?? [])]
                    .find((element) => element.id === id)
                  heading?.scrollIntoView({ block: 'start' })
                  heading?.focus({ preventScroll: true })
                }}>{children}</a>
              }
              const path = decodeURI(href)
              if (path === './HELP.md' || path === chineseGuidePath) {
                return <button type="button" className={linkClass} onClick={() => {
                  setLocale(path === './HELP.md' ? 'en' : 'zh')
                  content.current?.scrollIntoView({ block: 'start' })
                  content.current?.focus({ preventScroll: true })
                }}>{children}</button>
              }
              return <a href={new URL(href, repositoryDocs).href} target="_blank" rel="noreferrer"
                className={linkClass}>{children}</a>
            },
            code: ({ className, children }) => <code className={className ?? 'qn-inline-code'}>{children}</code>,
            table: ({ children }) => (
              <div className="qn-scroll my-3 overflow-x-auto rounded-lg border border-qn-border">
                <table className="w-full text-start">{children}</table>
              </div>
            ),
            th: ({ children }) => <th className="border-b border-qn-border bg-qn-inset px-3 py-1.5 text-start">{children}</th>,
            td: ({ children }) => <td className="border-b border-qn-border px-3 py-1.5">{children}</td>,
          }}>
          {guides[locale]}
        </ReactMarkdown>
      </div>
    </Modal>
  )
}
