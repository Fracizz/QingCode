import { asRecord, scalarText, type Json, type V2Item } from './agentV2'

// 手机每条消息都要在一次响应里送达，图片按单次工具结果设上限，超出的只报告数量。
const MAX_IMAGES = 4
const MAX_IMAGE_CHARS = 1536 * 1024
const RASTER_MIME = /^image\/(?:png|jpeg|gif|webp)$/i
const RASTER_PATH = /\.(?:png|jpe?g|gif|webp)$/i

/** Claude 的图片块带 source，pi 沿用 MCP 的 data 和 mimeType。 */
function imageUrl(block: Json): string | undefined {
  const source = block.type === 'image' ? asRecord(block.source) ?? block : null
  const mime = scalarText(source?.media_type) || scalarText(source?.mimeType)
  const data = scalarText(source?.data)
  return data && RASTER_MIME.test(mime) ? `data:${mime.toLowerCase()};base64,${data}` : undefined
}

/** 读取图片文件的步骤只需路径，客户端按路径加载，历史里不必再带一份原图。 */
function readsImageFile(item: V2Item): boolean {
  if (scalarText(item.tool).toLowerCase() !== 'read') return false
  const args = asRecord(item.arguments)
  return RASTER_PATH.test((scalarText(args?.file_path) || scalarText(args?.path)).trim())
}

/** 工具结果转成 contentItems：正文一项，随后是其中的图片。 */
export function toolContentItems(item: V2Item, text: string, content: unknown): Json[] {
  const items: Json[] = [{ type: 'text', text }]
  if (!Array.isArray(content) || readsImageFile(item)) return items
  let remaining = MAX_IMAGE_CHARS
  let count = 0
  for (const raw of content) {
    const block = asRecord(raw)
    const url = block && imageUrl(block)
    if (!url) continue
    if (count >= MAX_IMAGES || url.length > remaining) {
      items.push({ type: 'imageOmitted' })
      continue
    }
    count++
    remaining -= url.length
    items.push({ type: 'inputImage', imageUrl: url })
  }
  return items
}

/** 图片已随各自的 item/completed 送达，轮次结束时不再整批重发。客户端合并条目时保留已有的图片。 */
export function withoutResultImages(items: V2Item[]): V2Item[] {
  return items.map((item) => Array.isArray(item.contentItems) && item.contentItems.some((entry) => asRecord(entry)?.type === 'inputImage')
    ? { ...item, contentItems: item.contentItems.filter((entry) => asRecord(entry)?.type !== 'inputImage') } : item)
}
