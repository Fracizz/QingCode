import { afterEach, expect, it, vi } from 'vitest'
import { prepareTerminalAttachments } from './terminalAttachmentUpload'

const { call } = vi.hoisted(() => ({ call: vi.fn(async (..._args: unknown[]) => ({})) }))
vi.mock('../workspace/serverCall', () => ({ serverCall: call }))

afterEach(() => vi.unstubAllGlobals())

it('另存的图片沿用正文里的标签名，本机已有的文件直接用原路径', async () => {
  vi.stubGlobal('window', { qn: { pathForFile: (file: File) => file.name === 'local.png' ? 'D:\\pics\\local.png' : '' } })
  const file = (name: string) => ({ name, size: 1, arrayBuffer: async () => new ArrayBuffer(1) }) as File
  const { paths } = await prepareTerminalAttachments('local', { cwd: '/work', backend: 'pty' } as never, [
    { kind: 'file', file: file('image.png'), name: 'image-2.png' },
    { kind: 'file', file: file('local.png'), name: 'local-2.png' },
  ])
  expect(paths[0]).toMatch(/^\/work\/\.qingcode\/terminal-paste\/[^/]+\/image-2\.png$/)
  expect(paths[1]).toBe('D:\\pics\\local.png')
})
