import { describe, expect, it } from 'vitest'
import {
  FILE_LIST_MAX_BYTES, clipboardImageName, clipboardImageType, clipboardTypeFor,
  copiedFileFormats, decodeFileNameW, filePathsFromFormats, filePathsFromUriList,
  osClipboardType, pathsFromFilenamesPlist, rawOsClipboardFormat,
} from './terminalClipboardParse'

const utf16 = (text: string) => Buffer.concat([Buffer.from(text, 'utf16le'), Buffer.from([0, 0])])

describe('filePathsFromUriList', () => {
  it('POSIX：跳过注释、百分号解码，只接受 file:// 列表', () => {
    expect(filePathsFromUriList('# copied\nfile:///home/u/a.txt\nfile:///home/u/b%20c.txt\n', 'linux'))
      .toEqual(['/home/u/a.txt', '/home/u/b c.txt'])
    expect(filePathsFromUriList('file:///home/u/a.txt\nhttps://example.com/x', 'linux')).toEqual([])
    expect(filePathsFromUriList('# comment\n', 'linux')).toEqual([])
    expect(filePathsFromUriList('not a url', 'linux')).toEqual([])
  })

  it('Windows：file:///C:/ 转成反斜杠路径', () => {
    expect(filePathsFromUriList('file:///C:/Users/u/a.txt\r\nfile:///D:/x%20y.png\r\n', 'win32'))
      .toEqual(['C:\\Users\\u\\a.txt', 'D:\\x y.png'])
  })
})

describe('decodeFileNameW', () => {
  it('读 UTF-16LE、NUL 结尾的本机路径，拒绝非绝对路径和超限数据', () => {
    expect(decodeFileNameW(utf16('C:\\Users\\u\\截图.png'))).toBe('C:\\Users\\u\\截图.png')
    expect(decodeFileNameW(utf16('\\\\nas\\share\\a.txt'))).toBe('\\\\nas\\share\\a.txt')
    expect(decodeFileNameW(utf16('/home/u/a'))).toBeNull()
    expect(decodeFileNameW(Buffer.alloc(0))).toBeNull()
    expect(decodeFileNameW(Buffer.alloc(FILE_LIST_MAX_BYTES + 1))).toBeNull()
  })
})

describe('pathsFromFilenamesPlist', () => {
  it('解出 plist 里的绝对路径并处理 XML 实体', () => {
    const xml = '<?xml version="1.0"?><plist><array>' +
      '<string>/Users/u/a&amp;b.txt</string><string>/Users/u/空 格.png</string>' +
      '<string>not-a-path</string></array></plist>'
    expect(pathsFromFilenamesPlist(xml)).toEqual(['/Users/u/a&b.txt', '/Users/u/空 格.png'])
    expect(pathsFromFilenamesPlist('<string>/a&#x2f;b.txt</string>')).toEqual(['/a/b.txt'])
  })
})

describe('osClipboardType', () => {
  it('伪 MIME 与原生格式名互转', () => {
    expect(osClipboardType('FileNameW')).toBe('electron application/osclipboard;format="FileNameW"')
    expect(rawOsClipboardFormat(osClipboardType('NSFilenamesPboardType'))).toBe('NSFilenamesPboardType')
    expect(rawOsClipboardFormat('text/uri-list')).toBeNull()
    expect(rawOsClipboardFormat('electron application/bookmark')).toBeNull()
  })
})

describe('clipboardTypeFor / clipboardImageType', () => {
  it('在 types 里找标准 MIME 或伪 MIME', () => {
    expect(clipboardTypeFor(['text/plain', 'text/uri-list'], 'text/uri-list')).toBe('text/uri-list')
    const raw = osClipboardType('FileNameW')
    expect(clipboardTypeFor([raw], 'FileNameW')).toBe(raw)
    expect(clipboardTypeFor(['text/plain'], 'FileNameW')).toBeNull()
  })

  it('图片优先 image/png，其次其它 image/*', () => {
    expect(clipboardImageType(['text/plain', 'image/png', 'image/jpeg'])).toBe('image/png')
    expect(clipboardImageType(['text/plain', 'image/jpeg'])).toBe('image/jpeg')
    expect(clipboardImageType(['text/plain'])).toBeNull()
  })
})

describe('copiedFileFormats', () => {
  it('按平台列出要探测的复制文件逻辑格式', () => {
    expect(copiedFileFormats('win32')).toEqual(['text/uri-list', 'FileNameW'])
    expect(copiedFileFormats('darwin')).toEqual(['text/uri-list', 'NSFilenamesPboardType', 'public.file-url'])
    expect(copiedFileFormats('linux')).toEqual(['text/uri-list', 'x-special/gnome-copied-files'])
  })
})

describe('filePathsFromFormats', () => {
  it('text/uri-list 优先于原生格式', () => {
    const formats = {
      'text/uri-list': Buffer.from('file:///C:/work/a.txt\nfile:///C:/work/b.txt\n'),
      FileNameW: utf16('C:\\work\\other.txt'),
    }
    expect(filePathsFromFormats(formats, 'win32')).toEqual(['C:\\work\\a.txt', 'C:\\work\\b.txt'])
  })

  it('Windows 退化为 FileNameW 单路径', () => {
    expect(filePathsFromFormats({ FileNameW: utf16('D:\\demo\\截图.png') }, 'win32'))
      .toEqual(['D:\\demo\\截图.png'])
  })

  it('macOS 用 NSFilenamesPboardType plist 或 public.file-url', () => {
    expect(filePathsFromFormats({ NSFilenamesPboardType: Buffer.from(
      '<plist><array><string>/Users/u/a.txt</string><string>/Users/u/b.txt</string></array></plist>') }, 'darwin'))
      .toEqual(['/Users/u/a.txt', '/Users/u/b.txt'])
    expect(filePathsFromFormats({ 'public.file-url': Buffer.from('file:///Users/u/only.txt\n') }, 'darwin'))
      .toEqual(['/Users/u/only.txt'])
  })

  it('Linux 处理 text/uri-list 与 gnome-copied-files', () => {
    expect(filePathsFromFormats({ 'text/uri-list': Buffer.from('file:///work/a.txt\n') }, 'linux'))
      .toEqual(['/work/a.txt'])
    expect(filePathsFromFormats({ 'x-special/gnome-copied-files': Buffer.from('copy\nfile:///work/a.txt\nfile:///work/b.txt\n') }, 'linux'))
      .toEqual(['/work/a.txt', '/work/b.txt'])
  })

  it('超限或无有效格式时返回空', () => {
    expect(filePathsFromFormats({ 'text/uri-list': Buffer.alloc(FILE_LIST_MAX_BYTES + 1) }, 'linux')).toEqual([])
    expect(filePathsFromFormats({ 'text/uri-list': Buffer.from('https://example.com/x\n') }, 'linux')).toEqual([])
    expect(filePathsFromFormats({}, 'win32')).toEqual([])
  })
})

describe('clipboardImageName', () => {
  it('本地时间到毫秒，避免同批次重名', () => {
    expect(clipboardImageName(new Date(2026, 11, 7, 9, 5, 3, 42))).toBe('clipboard-20261207-090503-042.png')
  })
})
