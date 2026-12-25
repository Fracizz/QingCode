export function ignoreReplacedStopClick(elapsedMs: number, stopped: boolean, pointer: boolean): boolean {
  return pointer && elapsedMs >= 0 && elapsedMs < (stopped ? 450 : 350)
}
