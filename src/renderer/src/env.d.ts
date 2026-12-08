/// <reference types="vite/client" />
import type { CutwiseApi } from '../../shared/api.ts'

declare global {
  interface Window {
    api: CutwiseApi
  }
}
