import { useEffect, useRef, useState } from 'react'
import { Code, Eye } from 'lucide-react'
import { t } from '@qn/codex-client'
import { observeMermaid } from '@qn/codex-client/browser/mermaidPreview'
import { ImagePreviewGroup, ImageThumbnail } from './ImageThumbnail'
import { Button } from './ui'

export function MermaidBlock({ code, file = false }: { code: string; file?: boolean }) {
  const container = useRef<HTMLDivElement>(null)
  const [source, setSource] = useState(false)
  const [src, setSrc] = useState<string | null>()
  useEffect(() => {
    setSrc(undefined)
    return observeMermaid(container.current!, code, setSrc)
  }, [code])

  return <div ref={container} className="my-3 overflow-hidden rounded-lg border border-qn-border bg-qn-panel">
    <div className="flex min-h-11 items-center justify-between px-3 text-sm text-qn-muted">
      <span>Mermaid</span>
      {src === undefined && <span>{t('加载中…')}</span>}
      {src === null && <span role="status">{t('无法绘制此图，已显示源码')}</span>}
      {!file && src && <Button variant="ghost" className="qn-header-icon" aria-label={source ? t('Mermaid 预览') : t('查看源码')}
        onClick={() => setSource(!source)}>
        {source ? <Eye size={18} /> : <Code size={18} />}
      </Button>}
    </div>
    {source || !src ? <pre className="qn-pre overflow-x-auto"><code>{code}</code></pre> :
      <div className="flex justify-center p-2">
        <ImagePreviewGroup>
          <ImageThumbnail src={src} alt="Mermaid" className="max-w-full" onImageError={() => setSrc(null)} />
        </ImagePreviewGroup>
      </div>}
  </div>
}
