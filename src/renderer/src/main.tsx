import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import { restoreSizes } from './ui/resize.ts'
import './styles.css'
import './app.css'

restoreSizes()
createRoot(document.getElementById('root')!).render(<App />)
