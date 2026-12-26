// 用 Electron 离屏渲染图标母版：branding/icon-desktop.svg 生成安装包用的 ICO / PNG 和网页图标，
// branding/icon-home.svg 生成手机主屏图标，branding/icon.svg（扁平版）生成 16px 托盘图标。
// 同时生成更新安装窗口（build/update-window.nsh）顶部的图标位图。
// 运行：pnpm icons（= electron scripts/render-icons.cjs）
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const flatSvg = fs.readFileSync(path.join(root, 'branding/icon.svg'), 'utf8')
const desktopSvg = fs.readFileSync(path.join(root, 'branding/icon-desktop.svg'), 'utf8')
const homeSvg = fs.readFileSync(path.join(root, 'branding/icon-home.svg'), 'utf8')
// 60、72、84、96 对应桌面 48 图标在 125%～200% 缩放下的实际像素；缺了会由 Windows 从大图缩小，圆环边缘会发虚。
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 60, 64, 72, 84, 96, 128, 256]
const PNG_OUT = [
  ['apps/desktop/build/icon.png', 1024, desktopSvg],
  ['branding/icon-512.png', 512, desktopSvg],
  ['branding/icon-home-512.png', 512, homeSvg],
  ['apps/desktop/src/renderer/public/icon.png', 256, flatSvg],
]

// 更新安装窗口的图标区：96px 逻辑宽高内居中放 72px 图标，底色与窗口底色相同。各缩放比例单独出图，避免系统缩放发虚。
const UPDATE_ART = { scales: [100, 125, 150, 175, 200, 300], box: 96, icon: 72, background: '#181818' }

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

// 小尺寸保留桌面底块和留白，圆环使用扁平版的纯色。
const DETAILED_MIN_SIZE = 32
const HALO_LAYER = '<use href="#tile" fill="url(#halo)"/>'
const flatRing = flatSvg.match(/<path fill="(#[0-9A-Fa-f]{6})"/)?.[1]
if (!flatRing || !desktopSvg.includes(HALO_LAYER) || !desktopSvg.includes('url(#ring)')) {
  throw new Error('图标母版的圆环或光晕已变更，请同步小尺寸图标生成逻辑')
}
const smallDesktopSvg = desktopSvg.replace(HALO_LAYER, '').replace('url(#ring)', flatRing)

async function render(win, svg, size) {
  const source = svg === desktopSvg && size < DETAILED_MIN_SIZE ? smallDesktopSvg : svg
  const html = `<html><body style="margin:0;background:transparent">${svgForSize(source, size)}</body></html>`
  await win.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'))
  win.setContentSize(size, size)
  await new Promise((r) => setTimeout(r, 150))
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size })
  return img.resize({ width: size, height: size, quality: 'best' }).toPNG()
}

// NSIS 的 STATIC 控件只认 BMP。写 24 位、自下而上的位图，行宽按 4 字节对齐。
function toBmp(image) {
  const { width, height } = image.getSize()
  const source = image.toBitmap()
  const stride = Math.ceil(width * 3 / 4) * 4
  const bmp = Buffer.alloc(54 + stride * height)
  bmp.write('BM', 0, 'latin1')
  bmp.writeUInt32LE(bmp.length, 2)
  bmp.writeUInt32LE(54, 10)
  bmp.writeUInt32LE(40, 14)
  bmp.writeInt32LE(width, 18)
  bmp.writeInt32LE(height, 22)
  bmp.writeUInt16LE(1, 26)
  bmp.writeUInt16LE(24, 28)
  bmp.writeUInt32LE(stride * height, 34)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      source.copy(bmp, 54 + (height - 1 - y) * stride + x * 3, (y * width + x) * 4, (y * width + x) * 4 + 3)
    }
  }
  return bmp
}

async function renderUpdateArt(win, scale) {
  const px = (value) => Math.round(value * scale / 100)
  const size = px(UPDATE_ART.box)
  const html = `<html><body style="margin:0;display:grid;place-items:center;width:${size}px;height:${size}px;background:${UPDATE_ART.background}">`
    + `${svgForSize(desktopSvg, px(UPDATE_ART.icon))}</body></html>`
  await win.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'))
  win.setContentSize(size, size)
  await new Promise((r) => setTimeout(r, 150))
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size })
  return toBmp(image.resize({ width: size, height: size, quality: 'best' }))
}

app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1024, height: 1024, show: false, transparent: true, frame: false,
    useContentSize: true, webPreferences: { offscreen: true },
  })
  win.webContents.setZoomFactor(1)
  const images = []
  for (const size of ICO_SIZES) images.push({ size, png: await render(win, desktopSvg, size) })
  fs.writeFileSync(path.join(root, 'apps/desktop/build/icon.ico'), buildIco(images))
  for (const [file, size, svg] of PNG_OUT) {
    const out = path.join(root, file)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, await render(win, svg, size))
  }
  const artDir = path.join(root, 'apps/desktop/build/update-window')
  fs.mkdirSync(artDir, { recursive: true })
  for (const scale of UPDATE_ART.scales) fs.writeFileSync(path.join(artDir, `logo-${scale}.bmp`), await renderUpdateArt(win, scale))
  console.log('icons written:', ['apps/desktop/build/icon.ico', ...PNG_OUT.map((x) => x[0])].join(', '))
  app.quit()
})
