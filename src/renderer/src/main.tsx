// shared styles first, so the panels' own styles can refine them
import './styles.css'
import './app.css'
import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import { restoreSizes } from './ui/resize.tsx'

restoreSizes()
createRoot(document.getElementById('root')!).render(<App />)
