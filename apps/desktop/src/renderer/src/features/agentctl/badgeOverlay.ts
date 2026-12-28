// 按 5 × 8 网格绘制 0–9，避免小字号受系统字体和字距影响。
const digits = [
  'M2.5 0Q5 0 5 4T2.5 8T0 4T2.5 0ZM2.5 1.4Q1.5 1.4 1.5 4T2.5 6.6T3.5 4T2.5 1.4Z',
  'M.5 1.5L2.5 0H3.6V8H2V2L.5 3Z',
  'M0 1Q1 0 2.5 0Q5 0 5 2.3Q5 3.6 3.6 5L2 6.5H5V8H0V6.6L2.5 4Q4.5 1.5 2.4 1.5Q1 1.5 0 2.7Z',
  'M0 .6Q1 0 2.4 0Q4.8 0 4.8 2Q4.8 3.4 3.4 3.9Q5 4.2 5 5.6Q5 8 2.2 8Q1 8 0 7.5V6Q1 6.6 2 6.6Q3.4 6.6 3.4 5.5Q3.4 4.6 2 4.6H1V3.2H2Q3.2 3.2 3.2 2.2Q3.2 1.4 2 1.4Q1 1.4 0 2Z',
  'M0 5L2.6 0H4.5V5H5V6.4H4.5V8H3V6.4H0ZM1.4 5H3V2Z',
  'M.3 0H5V1.5H1.7L1.6 3Q5 2.5 5 5.4Q5 8 2 8Q1 8 0 7.6V6Q1 6.6 2.1 6.6Q3.4 6.6 3.4 5.4Q3.4 4 0 4.5Z',
  'M4.5 0V1.4Q2 1.4 1.6 3.4Q2 3 3 3Q5 3 5 5.4Q5 8 2.5 8T0 4.6Q0 0 4.5 0ZM2.5 4.2Q1.5 4.2 1.5 5.5T2.5 6.8T3.5 5.5T2.5 4.2Z',
  'M0 0H5V1.4L2.2 8H.4L3.3 1.5H0Z',
  'M2.5 0Q5 0 5 2.2Q5 3.3 3.8 3.9Q5 4.5 5 5.8Q5 8 2.5 8T0 5.8Q0 4.5 1.2 3.9Q0 3.3 0 2.2Q0 0 2.5 0ZM2.5 1.2Q1.5 1.2 1.5 2.3T2.5 3.4T3.5 2.3T2.5 1.2ZM2.5 4.6Q1.5 4.6 1.5 5.7T2.5 6.8T3.5 5.7T2.5 4.6Z',
  'M.5 8V6.5H1.9Q3.5 6.5 3.5 4.7Q3 5 2 5Q0 5 0 2.5Q0 0 2.5 0T5 2.7V4.7Q5 8 2 8ZM2.5 3.9Q3.6 3.9 3.6 2.5T2.5 1.1T1.4 2.5T2.5 3.9Z',
]

// Windows 的小图标在 96 DPI 下为 16px。按物理像素栅格化，避免把小图放大。
export function badgeOverlay(count: number, scale = 1): string | undefined {
  if (count <= 0) return
  const canvas = document.createElement('canvas')
  const size = Math.min(80, Math.max(16, Math.round(16 * scale)))
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const px = (value: number) => Math.round(value * size / 16)
  const colors = getComputedStyle(document.documentElement)
  ctx.fillStyle = colors.getPropertyValue('--color-qn-taskbar-badge').trim()
  ctx.beginPath()
  ctx.arc(size / 2, size / 2, size / 2, 0, 2 * Math.PI)
  ctx.fill()
  ctx.fillStyle = colors.getPropertyValue('--color-qn-taskbar-badge-text').trim()

  const drawDigit = (digit: number, x: number, width: number, height: number) => {
    ctx.save()
    ctx.translate(x, (size - height) / 2)
    ctx.scale(width / 5, height / 8)
    ctx.fill(new Path2D(digits[digit]), 'evenodd')
    ctx.restore()
  }
  if (count < 10) {
    drawDigit(count, (size - px(7)) / 2, px(7), px(10))
  } else if (count <= 99) {
    drawDigit(Math.floor(count / 10), px(2), px(5), px(8))
    drawDigit(count % 10, size - px(2) - px(5), px(5), px(8))
  } else {
    // 两个 9 等宽，加号横竖笔画落在整像素上，避免分数缩放时一边发虚。
    const width = Math.min(px(4), Math.floor((size - 2 * px(1) - 2) / 3))
    const stroke = px(1.3)
    const plus = size - px(1) - width
    drawDigit(9, px(1), width, px(8))
    drawDigit(9, Math.round((size - width) / 2), width, px(8))
    ctx.fillRect(plus, Math.floor((size - stroke) / 2), width, stroke)
    ctx.fillRect(plus + Math.round((width - stroke) / 2), Math.floor((size - px(5)) / 2), stroke, px(5))
  }
  return canvas.toDataURL()
}
