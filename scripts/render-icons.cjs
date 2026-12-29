// 用 Electron 离屏渲染图标。桌面和网页共用纯色母版，手机主屏另用可裁切的 icon-home.svg。
// 同时生成更新安装窗口（build/update-window.nsh）顶部的图标位图。
// 运行：pnpm icons（= electron scripts/render-icons.cjs）
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const desktopSvg = fs.readFileSync(path.join(root, 'branding/icon-desktop.svg'), 'utf8')
const homeSvg = fs.readFileSync(path.join(root, 'branding/icon-home.svg'), 'utf8')
// 覆盖 16、24、32、48 逻辑像素从 100% 到 200% 的常用缩放档位，避免 175% 下的 42px、56px 图标二次缩放。
const ICO_SIZES = [16, 20, 24, 28, 30, 32, 36, 40, 42, 48, 56, 60, 64, 72, 84, 96, 128, 256]
// 只有 Windows ICO 使用金属黑底。复用母版轮廓，分别绘制底色和向内裁切的上沿高光。
const windowsSvg = desktopSvg.replace(/(<path id="tile" [^>]+\/>)\s*<g id="mark">/, `<defs>
    $1
    <linearGradient id="base" x1="0" x2="0" y1="0" y2="1">
      <stop offset="0" stop-color="#414144"/>
      <stop offset="0.17" stop-color="#333437"/>
      <stop offset="0.37" stop-color="#1B1C1F"/>
      <stop offset="0.53" stop-color="#070709"/>
      <stop offset="0.68" stop-color="#010102"/>
      <stop offset="1" stop-color="#000000"/>
    </linearGradient>
    <linearGradient id="light" x1="0" x2="0" y1="0" y2="1">
      <stop offset="0" stop-color="#FFFFFF" stop-opacity="0.39"/>
      <stop offset="0.11" stop-color="#FFFFFF" stop-opacity="0.17"/>
      <stop offset="0.32" stop-color="#FFFFFF" stop-opacity="0.045"/>
      <stop offset="0.48" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="inside"><use href="#tile"/></clipPath>
  </defs>
  <use href="#tile" fill="url(#base)"/>
  <use href="#tile" fill="none" stroke="url(#light)" stroke-width="17" clip-path="url(#inside)"/>
  <g id="mark" transform="translate(256 256) scale(0.95) translate(-256 -256)">`)
if (windowsSvg === desktopSvg) throw new Error('桌面图标母版缺少 tile 底块或 mark 前景组')
const PNG_OUT = [
  ['apps/desktop/build/icon.png', 1024, desktopSvg],
  ['branding/icon-512.png', 512, desktopSvg],
  ['branding/icon-home-512.png', 512, homeSvg],
  ['apps/desktop/src/renderer/public/icon.png', 256, desktopSvg],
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

function svgForSize(svg, size) {
  return svg.replace('<svg ', `<svg width="${size}" height="${size}" `)
}

async function render(win, svg, size) {
  const html = `<html><body style="margin:0;background:transparent">${svgForSize(svg, size)}</body></html>`
  return (await captureIcon(win, html, size)).toPNG()
}

async function captureIcon(win, html, size) {
  await win.loadURL('data:text/html;base64,' + Buffer.from(html).toString('base64'))
  win.setContentSize(size, size)
  // 用最终布局把桌面光标的四条直边对齐到整像素，保留圆角的抗锯齿。
  await win.webContents.executeJavaScript(`{
    const cursor = document.getElementById('cursor')
    if (cursor) {
      const { a, d, e, f } = cursor.getScreenCTM()
      const { left, top, right, bottom } = cursor.getBoundingClientRect()
      cursor.setAttribute('x', (Math.round(left) - e) / a)
      cursor.setAttribute('y', (Math.round(top) - f) / d)
      cursor.setAttribute('width', (Math.round(right) - Math.round(left)) / a)
      cursor.setAttribute('height', (Math.round(bottom) - Math.round(top)) / d)
    }
  }`)
  await new Promise((r) => setTimeout(r, 150))
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size })
  return img.resize({ width: size, height: size, quality: 'best' })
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
  return toBmp(await captureIcon(win, html, size))
}

app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1024, height: 1024, show: false, transparent: true, frame: false,
    useContentSize: true, webPreferences: { offscreen: true },
  })
  win.webContents.setZoomFactor(1)
  const images = []
  for (const size of ICO_SIZES) images.push({ size, png: await render(win, windowsSvg, size) })
  fs.writeFileSync(path.join(root, 'apps/desktop/build/icon.ico'), buildIco(images))
  for (const [file, size, svg] of PNG_OUT) {
    const out = path.join(root, file)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, await render(win, svg, size))
  }
  // README 和官网都使用独立的静态资源，避免手动同步时遗漏。
  fs.writeFileSync(path.join(root, 'branding/icon.svg'), desktopSvg)
  fs.writeFileSync(path.join(root, 'apps/website/public/assets/icon.svg'), desktopSvg)
  fs.copyFileSync(path.join(root, 'branding/icon-512.png'), path.join(root, 'apps/website/public/assets/icon-512.png'))
  const artDir = path.join(root, 'apps/desktop/build/update-window')
  fs.mkdirSync(artDir, { recursive: true })
  for (const scale of UPDATE_ART.scales) fs.writeFileSync(path.join(artDir, `logo-${scale}.bmp`), await renderUpdateArt(win, scale))
  console.log('icons written:', ['apps/desktop/build/icon.ico', ...PNG_OUT.map((x) => x[0])].join(', '))
  app.quit()
})
