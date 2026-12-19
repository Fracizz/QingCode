import type { ComponentProps } from 'react'
import { UserInputCard as SharedCard } from '../../../../desktop/src/renderer/src/components/UserInputCard'

export function UserInputCard(props: ComponentProps<typeof SharedCard>) {
  return <SharedCard {...props} mobile />
}
