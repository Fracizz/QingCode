import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const SIZE = 640
const MAX_OUTPUT = 256 * 1024
const options = { timeout: 6000, maxBuffer: MAX_OUTPUT, windowsHide: true }

// 图片经标准输入传入，命令和参数不包含会话给出的文件名或 URL。
const pillow = `
import io,sys
from PIL import Image, ImageOps
im=Image.open(io.BytesIO(sys.stdin.buffer.read()),formats=['PNG','JPEG','WEBP','GIF'])
if im.width*im.height>40000000: sys.exit(1)
im.thumbnail((${SIZE},${SIZE}))
im=ImageOps.exif_transpose(im).convert('RGBA')
out=Image.new('RGB',im.size,'white')
out.paste(im,mask=im.getchannel('A'))
out.save(sys.stdout.buffer,'JPEG',quality=78)
`

const drawing = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$data=New-Object IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($data)
$data.Position=0
$image=[Drawing.Image]::FromStream($data)
if ([long]$image.Width*$image.Height -gt 40000000) { exit 1 }
$scale=[Math]::Min(1.0,${SIZE}.0/[Math]::Max($image.Width,$image.Height))
$out=New-Object Drawing.Bitmap ([Math]::Max(1,[int]($image.Width*$scale))),([Math]::Max(1,[int]($image.Height*$scale)))
$g=[Drawing.Graphics]::FromImage($out)
$g.Clear([Drawing.Color]::White)
$g.InterpolationMode='HighQualityBicubic'
$g.DrawImage($image,0,0,$out.Width,$out.Height)
$g.Dispose()
$out.Save([Console]::OpenStandardOutput(),[Drawing.Imaging.ImageFormat]::Jpeg)
`

async function resize(input: Buffer): Promise<Buffer> {
  if (process.platform === 'darwin') {
    const dir = await mkdtemp(join(tmpdir(), 'qn-preview-'))
    try {
      const src = join(dir, 'source')
      const dst = join(dir, 'thumb.jpg')
      await writeFile(src, input)
      await promisify(execFile)('/usr/bin/sips', ['-Z', String(SIZE), '-s', 'format', 'jpeg', src, '--out', dst], options)
      return await readFile(dst)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  const windows = process.platform === 'win32'
  return new Promise((resolve, reject) => {
    const child = execFile(windows ? 'powershell.exe' : 'python3',
      windows ? ['-NoProfile', '-NonInteractive', '-Command', drawing] : ['-I', '-c', pillow],
      { ...options, encoding: 'buffer' }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin?.on('error', () => { /* 解码器提前退出时由回调处理。 */ })
    child.stdin?.end(input)
  })
}

// 限制同时解码的图片数，避免打开长图集时阻塞其它请求。
let active = 0
const waiting: Array<() => void> = []

export async function mobileThumbnail(content: string): Promise<string | null> {
  if (active >= 2) await new Promise<void>((resolve) => waiting.push(resolve))
  else active++
  try {
    const data = await resize(Buffer.from(content, 'base64'))
    if (data.length > MAX_OUTPUT || data[0] !== 0xff || data[1] !== 0xd8) return null
    return 'data:image/jpeg;base64,' + data.toString('base64')
  } catch {
    // 没有可用的系统解码器时保留点击原图的入口，避免预览自动退回下载大图。
    return null
  } finally {
    const next = waiting.shift()
    if (next) next()
    else active--
  }
}
