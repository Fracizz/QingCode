// 用 Electron 离屏渲染图标母版：branding/icon-desktop.svg 生成安装包用的 ICO / PNG 和网页图标，
// branding/icon-home.svg 生成手机主屏图标，branding/icon.svg（扁平版）生成 16px 托盘图标。
// 运行：pnpm icons（= electron scripts/render-icons.cjs）
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const flatSvg = fs.readFileSync(path.join(root, 'branding/icon.svg'), 'utf8')
const desktopSvg = fs.readFileSync(path.join(root, 'branding/icon-desktop.svg'), 'utf8')
const homeSvg = fs.readFileSync(path.join(root, 'branding/icon-home.svg'), 'utf8')
// 60、72、84、96 对应桌面 48 图标在 125%～200% 缩放下的实际像素；缺了会由 Windows 从大图缩小，边缘微光会变淡发虚。
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 60, 64, 72, 84, 96, 128, 256]
const PNG_OUT = [
  ['apps/desktop/build/icon.png', 1024, desktopSvg],
  ['branding/icon-512.png', 512, desktopSvg],
  ['branding/icon-home-512.png', 512, homeSvg],
  ['apps/desktop/src/renderer/public/icon.png', 256, flatSvg],
]

// 32px 以下把圆环光晕和环境光收弱，否则圆环只有两三个像素宽，边缘会发虚。
function softenGlow(svg) {
  const next = svg
    .replace('opacity="0.4" filter="url(#glow)"', 'opacity="0.15" filter="url(#glow)"')
    .replace('"#2FBFA6" stop-opacity="0.12"', '"#2FBFA6" stop-opacity="0.06"')
  if (!next.includes('opacity="0.15" filter') || !next.includes('"#2FBFA6" stop-opacity="0.06"')) throw new Error('icon-desktop.svg 的光晕写法已变，请同步 softenGlow')
  return next
}

// ICO 允许直接内嵌 PNG（Vista+），按尺寸从小到大写入目录项。
function buildIco(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  const dir = Buffer.alloc(16 * images.length)
  let offset = 6 + dir.length
  images.forEach(({ size, png }, i) => {
    const o = i * 16
    dir.writeUInt8(size >= 256 ? 0 : size, o)
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1)
    dir.writeUInt8(0, o + 2)
    dir.writeUInt8(0, o + 3)
    dir.writeUInt16LE(1, o + 4)
    dir.writeUInt16LE(32, o + 6)
    dir.writeUInt32LE(png.length, o + 8)
    dir.writeUInt32LE(offset, o + 12)
    offset += png.length
  })
  return Buffer.concat([header, dir, ...images.map((x) => x.png)])
}

// 桌面母版四周有留白（viewBox 从负坐标开始）。留白取整数物理像素，底块边缘才落在像素边界上，小图标不发虚。
// 扁平版和主屏版 viewBox 从 0 开始，保持原样。
function svgForSize(svg, size) {
  return svg
    .replace('<svg ', `<svg width="${size}" height="${size}" `)
    .replace(/viewBox="-(\d+) -\1 (\d+) \2"/, (_, pad, box) => {
      const margin = Math.round(size * pad / box)
      const tile = box - 2 * pad
      const unit = tile / (size - 2 * margin)
      return `viewBox="${-margin * unit} ${-margin * unit} ${size * unit} ${size * unit}"`
    })
}

async function render(win, svg, size) {
  const html = `<html><body style="margin:0;background:transparent">${svgForSize(svg, size)}</body></html>`
  await win.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'))
  win.setContentSize(size, size)
  await new Promise((r) => setTimeout(r, 150))
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size })
  return img.resize({ width: size, height: size, quality: 'best' }).toPNG()
}

app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1024, height: 1024, show: false, transparent: true, frame: false,
    useContentSize: true, webPreferences: { offscreen: true },
  })
  win.webContents.setZoomFactor(1)
  const images = []
  for (const size of ICO_SIZES) images.push({ size, png: await render(win, size < 32 ? softenGlow(desktopSvg) : desktopSvg, size) })
  fs.writeFileSync(path.join(root, 'apps/desktop/build/icon.ico'), buildIco(images))
  for (const [file, size, svg] of PNG_OUT) {
    const out = path.join(root, file)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, await render(win, svg, size))
  }
  console.log('icons written:', ['apps/desktop/build/icon.ico', ...PNG_OUT.map((x) => x[0])].join(', '))
  app.quit()
})
