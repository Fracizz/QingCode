/** 两端共用的实心设备图形（24 网格），各端交给 lucide 的 createLucideIcon 生成组件。只保留轮廓，16px 下仍能分辨。 */
export type Shape = ['path' | 'rect' | 'circle', Record<string, string>]
const solid = { fill: 'currentColor', stroke: 'none' }

export const computerShape: Shape[] = [
  ['rect', { ...solid, x: '2.5', y: '4', width: '19', height: '12.5', rx: '3', key: 'screen' }],
  ['path', { d: 'M8.75 20h6.5', key: 'stand' }],
]
export const serverShape: Shape[] = [
  ['rect', { ...solid, x: '3', y: '4', width: '18', height: '7', rx: '2.5', key: 'top' }],
  ['rect', { ...solid, x: '3', y: '13', width: '18', height: '7', rx: '2.5', key: 'bottom' }],
]
export const phoneShape: Shape[] = [
  ['path', { ...solid, fillRule: 'evenodd', key: 'body',
    d: 'M9 2.5h6a3 3 0 0 1 3 3v13a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3v-13a3 3 0 0 1 3-3Zm1.75 14.6a.9.9 0 0 0 0 1.8h2.5a.9.9 0 0 0 0-1.8Z' }],
]
/** 线路中间的一个节点，对应 Hub 的中转作用。 */
export const hubShape: Shape[] = [
  ['circle', { ...solid, cx: '12', cy: '12', r: '4.5', key: 'node' }],
  ['path', { d: 'M2 12h2.5M19.5 12H22', key: 'line' }],
]

/** 收发状态：标签和连线上移动的小图标用同一图形。三个点是镂空的，露出所在的底色。 */
export const flowPaths = {
  reply: 'M8 3.5h8a6 6 0 0 1 6 6V13a6 6 0 0 1-6 6h-4.6l-4.1 2.9a.8.8 0 0 1-1.3-.65V18.6A6 6 0 0 1 2 13V9.5a6 6 0 0 1 6-6Z'
    + 'M6.15 11.25a1.45 1.45 0 1 0 2.9 0a1.45 1.45 0 1 0-2.9 0ZM10.55 11.25a1.45 1.45 0 1 0 2.9 0a1.45 1.45 0 1 0-2.9 0ZM14.95 11.25a1.45 1.45 0 1 0 2.9 0a1.45 1.45 0 1 0-2.9 0Z',
  send: 'M21.3 3.9 14.6 20.4a1 1 0 0 1-1.87-.05L10.6 13.4 3.65 11.27a1 1 0 0 1-.05-1.87L20.1 2.7a.93.93 0 0 1 1.2 1.2Z',
}
export const replyShape: Shape[] = [['path', { ...solid, fillRule: 'evenodd', d: flowPaths.reply, key: 'bubble' }]]
export const sendShape: Shape[] = [['path', { ...solid, d: flowPaths.send, key: 'plane' }]]
