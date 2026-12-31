import { useEffect, useRef, useState } from 'react'
import { Code, Eye } from 'lucide-react'
import { t } from '@qn/codex-client'
import { observeMermaid } from '@qn/codex-client/browser/mermaidPreview'
import { CodeBlock } from './CodeBlock'
import { ImagePreviewGroup } from './ImagePreview'
import { MessageImage } from './MessageImage'
import { IconButton } from './ui'

export function MermaidBlock({ code, file = false }: { code: string; file?: boolean }) {
  const container = useRef<HTMLDivElement>(null)
  const [source, setSource] = useState(false)
  const [src, setSrc] = useState<string | null>()
  useEffect(() => {
    setSrc(undefined)
    return observeMermaid(container.current!, code, setSrc)
  }, [code])

  return <div ref={container} data-mermaid-pending={src === undefined || undefined} className="my-3 overflow-hidden rounded-lg bg-qn-panel shadow-[var(--qn-card-shadow)]">
    <div data-image-skip className="flex min-h-9 items-center justify-between px-3 text-ui-sm text-qn-muted">
      <span>Mermaid</span>
      {src === undefined && <span>{t('加载中…')}</span>}
      {src === null && <span role="status">{t('无法绘制此图，已显示源码')}</span>}
      {!file && src && <IconButton label={source ? t('Mermaid 预览') : t('查看源码')} onClick={() => setSource(!source)}>
        {source ? <Eye size={16} /> : <Code size={16} />}
      </IconButton>}
    </div>
    {source || !src ? <CodeBlock code={code} lang="mermaid" streaming /> :
      <div className="flex justify-center p-2">
        <ImagePreviewGroup>
          <MessageImage src={src} label="Mermaid" inline onImageError={() => setSrc(null)} />
        </ImagePreviewGroup>
      </div>}
  </div>
}
