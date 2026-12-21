import type { ClipboardEvent, DragEvent } from 'react'
import { browserBuild } from './browserGateway'

/**
 * 浏览器里粘贴或拖入文件。剪贴板带文字时不处理：从表格或文档复制会同时带一张渲染图，用户要的是文字。
 * 用捕获阶段处理，先于编辑器自己的粘贴和拖放逻辑。
 */
export function fileTransferHandlers(onFiles?: (files: File[]) => void) {
  if (!browserBuild || !onFiles) return {}
  const accept = (event: ClipboardEvent | DragEvent, files: FileList) => {
    event.preventDefault()
    event.stopPropagation()
    onFiles([...files])
  }
  return {
    onPasteCapture: (event: ClipboardEvent) => {
      const { files } = event.clipboardData
      if (files.length && !event.clipboardData.getData('text/plain')) accept(event, files)
    },
    onDragOverCapture: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    },
    onDropCapture: (event: DragEvent) => {
      if (event.dataTransfer.files.length) accept(event, event.dataTransfer.files)
    },
  }
}
