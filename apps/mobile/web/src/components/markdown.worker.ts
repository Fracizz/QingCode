import { registerMarkdownWorker } from '@qn/codex-client/browser/markdownWorker'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

registerMarkdownWorker((text, capture) => {
  ReactMarkdown({
    children: text,
    remarkPlugins: [remarkGfm],
    rehypePlugins: [() => (tree) => {
      capture(tree)
      return { ...tree, children: [] }
    }],
  })
})
