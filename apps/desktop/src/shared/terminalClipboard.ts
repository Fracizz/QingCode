/** 终端粘贴读取到的剪贴板内容：文件列表优先，其次文本，最后是截图。 */
export type TerminalClipboardPayload =
  | { kind: 'files'; paths: string[] }
  | { kind: 'text'; text: string }
  | { kind: 'image'; name: string; data: string }
  | { kind: 'tooLarge' }
  | { kind: 'empty' }

/** 读取剪贴板里复制的本机文件内容（base64），用于上传到远程目标。 */
export type TerminalLocalFile =
  | { kind: 'file'; data: string }
  | { kind: 'notFile' }
  | { kind: 'tooLarge' }

/** 单个附件上限：经 MessagePort 与 daemon 帧（16 MiB）传 base64，需为编码留出余量。 */
export const MAX_TERMINAL_ATTACHMENT_BYTES = 10 * 1024 * 1024
