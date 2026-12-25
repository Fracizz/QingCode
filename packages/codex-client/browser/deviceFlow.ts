import type { DeviceFlow } from '../src/deviceActivity'

/** 两端共用同一套小图标。纸飞机朝向路径切线，回复气泡始终竖直。 */
export function devicePacket(flow: Exclude<DeviceFlow, 'idle'>, path: string) {
  const [body, detail] = flow === 'send'
    ? ['M7 0L-6.5-5.6-4 0-6.5 5.6Z', 'M-5-.9L4 0-5 .9Z']
    : ['M-6 0C-6-7 6-7 6 0C6 3.5 2 6-2 4.7L-5.6 6-4.7 3.1Q-6 2-6 0Z',
      'M-3.6 0a.85.85 0 1 0 1.7 0a.85.85 0 1 0-1.7 0M-.85 0a.85.85 0 1 0 1.7 0a.85.85 0 1 0-1.7 0M1.9 0a.85.85 0 1 0 1.7 0a.85.85 0 1 0-1.7 0']
  return { body, detail, style: { offsetPath: `path("${path}")` } }
}
