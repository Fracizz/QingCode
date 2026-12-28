import { createContext } from 'react'

export const PreviewContext = createContext<((address?: string) => void) | null>(null)
