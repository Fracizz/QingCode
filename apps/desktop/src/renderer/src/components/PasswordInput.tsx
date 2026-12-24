import { Eye, EyeOff } from 'lucide-react'
import { useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { t } from '@qn/codex-client'
import { cn } from '../lib/cn'

/**
 * 密码/口令输入框：右侧眼睛图标切换明文显示；默认隐藏，组件卸载即恢复隐藏。
 * 传入 onReveal 时，输入为空点眼睛会取回已保存的内容。它只用于显示，修改后才经 onChange 交给表单。
 */
export function PasswordInput({ className, onReveal, value, onChange, ...props }: Omit<ComponentPropsWithoutRef<'input'>, 'type'> & {
  /** 取回失败时由调用方提示并返回 undefined */
  onReveal?: () => Promise<string | undefined>
}) {
  const [visible, setVisible] = useState(false)
  const [saved, setSaved] = useState<string | null>(null)
  // 取回期间又输入或再次点击时，丢弃迟到的结果。
  const request = useRef(0)
  const toggle = async () => {
    const id = ++request.current
    if (visible) {
      setSaved(null)
      setVisible(false)
      return
    }
    if (onReveal && !value) {
      const secret = await onReveal()
      if (secret === undefined || id !== request.current) return
      setSaved(secret)
    }
    setVisible(true)
  }
  return (
    <div className="relative">
      <input {...props} value={saved ?? value}
        onChange={(event) => {
          request.current++
          setSaved(null)
          onChange?.(event)
        }}
        type={visible ? 'text' : 'password'} className={cn('qn-input pr-9', className)} />
      <button
        type="button"
        tabIndex={-1}
        aria-label={visible ? t('隐藏密码') : t('显示密码')}
        data-qn-tip={visible ? t('隐藏密码') : t('显示密码')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void toggle()}
        className="absolute inset-y-0 right-1 my-auto inline-flex h-7 w-7 items-center justify-center rounded-md text-qn-muted hover:bg-qn-hover hover:text-qn-text"
      >
        {visible ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  )
}
