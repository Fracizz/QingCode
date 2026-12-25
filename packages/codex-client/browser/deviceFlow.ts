import type { DeviceFlow } from '../src/deviceActivity'
import { flowPaths } from './deviceIcons'

/** 连线上移动的小图标。纸飞机转到水平后沿路径切线飞行，回复气泡始终竖直。 */
export function devicePacket(flow: Exclude<DeviceFlow, 'idle'>, path: string) {
  return {
    d: flowPaths[flow],
    transform: `${flow === 'send' ? 'rotate(45) ' : ''}scale(0.6) translate(-12 -12)`,
    style: { offsetPath: `path("${path}")` },
  }
}
