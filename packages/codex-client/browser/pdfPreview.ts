import { isPdfPath } from '../src/sandboxImages'

/** 只把完整且带 %PDF- 文件头的内容交给浏览器。切换文件或卸载时释放 Blob。 */
export function pdfFrameRef(path: string, content: string, encoding: string | null, truncated: boolean) {
  if (!isPdfPath(path) || !navigator.pdfViewerEnabled || truncated || encoding !== 'base64' || !content.startsWith('JVBERi0')) {
    return undefined
  }
  return (frame: HTMLIFrameElement | null) => {
    if (!frame) return
    const bytes = Uint8Array.from(atob(content), (char) => char.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
    frame.src = url
    return () => URL.revokeObjectURL(url)
  }
}
