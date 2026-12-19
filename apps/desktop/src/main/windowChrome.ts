/** 把 #rrggbb 颜色叠上一层不透明度为 scrim 的黑色遮罩，与页面里 rgb(0 0 0 / scrim) 的合成结果一致。 */
export function dimColor(hex: string, scrim: number): string {
  return hex.replace(/[\da-f]{2}/gi, (channel) =>
    Math.round(Number.parseInt(channel, 16) * (1 - scrim)).toString(16).padStart(2, '0'))
}

/** 渲染进程传来的遮罩不透明度；非法值按没有遮罩处理。 */
export function parseScrim(value: unknown): number {
  return typeof value === 'number' && value >= 0 && value <= 1 ? value : 0
}
