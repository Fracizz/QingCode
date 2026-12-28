// 对话标题里的图片占位处理，无 Node 依赖，目标机服务、桌面和手机共用。

/** 正文开头的图片标签：`[image.png]`、CLI 的 `[Image #1]` 与 `[Image: source: …]`。Markdown 链接不算。 */
const LEADING_IMAGES = /^(?:\s*\[(?:Image(?: #\d+|: source: [^\]\n]+)?|[^[\]\n]+\.(?:png|jpe?g|gif|webp|bmp|svg|avif|heic))\](?!\())+\s*/iu

/** Claude 为图片消息自动生成、不含任何内容的标题，如 `Image`、`Image attachment`、`Image #1 attachment`。 */
const IMAGE_ONLY = /^\[?(?:images?(?:\.(?:png|jpe?g|gif|webp))?(?:\s*(?:#\d+|,|&|and\b))*(?:\s+attachments?)?|(?:图片|图像|截图)(?:附件)?)\]?$/iu

/** 标题改用图片后面的正文；只有图片时保留原文，避免标题变空。 */
export function withoutLeadingImages(text: string): string {
  return text.replace(LEADING_IMAGES, '') || text
}

/** 文本只有图片占位，不能说明对话内容。 */
export function isImageOnlyTitle(text: string): boolean {
  const body = text.replace(LEADING_IMAGES, '').trim()
  return text.trim() !== '' && (!body || IMAGE_ONLY.test(body))
}
