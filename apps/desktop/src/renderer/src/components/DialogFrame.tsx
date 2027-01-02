import { useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { Dialog } from 'radix-ui'
import { cn } from '../lib/cn'
import { MOTION_SHORT, motionEnabled, playExitCopy } from '../lib/motion'
import { useWindowScrim } from '../lib/theme'

export function DialogFrame({
  open = true,
  onClose,
  beforeClose,
  described,
  overlayClassName,
  scrim = 0.6,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<typeof Dialog.Content>, 'onEscapeKeyDown' | 'onPointerDownOutside'> & {
  open?: boolean
  onClose?: () => void
  /** Esc、遮罩或关闭按钮请求关闭前调用；返回 false 时保持打开（如有未保存的修改需要先确认）。 */
  beforeClose?: () => boolean
  described?: boolean
  overlayClassName?: string
  /** 黑色遮罩的不透明度，系统窗口按钮按同一数值压暗。 */
  scrim?: number
}) {
  // 主机密钥确认等必须显式作答的对话框不能被 Esc 或遮罩关掉。
  const blockDismiss = onClose ? undefined : (event: Event) => event.preventDefault()
  // 调用方多为条件渲染，onClose 后对话框会被直接卸载。Esc、遮罩和关闭按钮先在本地播完退出动画再通知调用方；
  // 「取消」「完成」等按钮直接卸载时，由下面的静态副本补播同样的退出动画，提交结果不必等动画。
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
  }, [])
  const overlayRef = useRef<HTMLDivElement>(null)
  // Portal 晚一拍挂载，卸载时再取节点；父级清理早于子级移除，此时节点还在。
  useLayoutEffect(() => () => playExitCopy(overlayRef.current), [])
  useWindowScrim(open && !closing, scrim)
  const requestClose = () => {
    if (!onClose || closing) return
    if (beforeClose && !beforeClose()) return
    if (!motionEnabled()) {
      onClose()
      return
    }
    setClosing(true)
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null
      onClose()
    }, MOTION_SHORT)
  }

  return (
    <Dialog.Root
      open={open && !closing}
      onOpenChange={(next) => {
        if (!next) requestClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          ref={overlayRef}
          className={cn('qn-no-drag fixed inset-0 z-50', overlayClassName)}
          style={{ backgroundColor: `rgb(0 0 0 / ${scrim})` }}
        >
          <Dialog.Content
            {...(described ? {} : { 'aria-describedby': undefined })}
            onEscapeKeyDown={blockDismiss}
            onPointerDownOutside={blockDismiss}
            className={cn(
              'qn-no-drag qn-dialog-surface flex flex-col overflow-hidden rounded-xl bg-qn-panel shadow-[var(--qn-shadow-dialog)] outline-none forced-colors:border',
              className,
            )}
            {...props}
          />
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
