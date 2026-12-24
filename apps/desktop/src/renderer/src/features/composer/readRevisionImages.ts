import { t, translateMessage } from '@qn/codex-client'
import { readImage } from '../../lib/attachmentIo'
import { isSupportedImage, screenFiles, type ImageSupport } from './images'
import type { AddedImages } from './useMessageRevision'

/** 筛选并读取图片。未添加的逐个说明原因，不静默丢弃。 */
export async function readRevisionImages(files: File[], support: ImageSupport, existingImages: number): Promise<AddedImages> {
  const { accepted, rejected } = screenFiles(files, {
    existingImages, imagesAllowed: support.allowed, unsupportedReason: support.reason ?? undefined,
  })
  const problems = rejected.map(({ name, reason }) => t('{name}：{reason}', { name, reason: translateMessage(reason) }))
  const images = await Promise.all(accepted.map(async (file) => {
    try {
      if (!isSupportedImage(file)) throw new Error(t('编辑消息时只能添加图片'))
      return { name: file.name, dataUrl: (await readImage(file)).dataUrl, file }
    } catch (error) {
      problems.push(t('{name}：{reason}', { name: file.name || t('粘贴的图片'), reason: error instanceof Error ? translateMessage(error.message) : t('读取失败') }))
      return null
    }
  }))
  return { images: images.filter((image) => image !== null), problem: problems.join(t('；')) || undefined }
}
