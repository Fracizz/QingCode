export const TOKEN_SPEED_METHOD = 'qingcode/tokenSpeed/updated'

/** 只传计数与目标机测出的时间差，不传时钟或文本。输入只取有明确起点的首请求。 */
export type TokenSpeed = {
  firstMs?: number
  input?: number
  cached?: number
  output?: number
  generationMs?: number
  samples?: number
  liveRate?: number
}
