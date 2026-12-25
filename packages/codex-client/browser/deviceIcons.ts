/** 两端共用的实心设备图形（24 网格），各端交给 lucide 的 createLucideIcon 生成组件。只保留轮廓，16px 下仍能分辨。 */
type Shape = ['path' | 'rect' | 'circle', Record<string, string>]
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
