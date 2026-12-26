import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/bricolage-grotesque'
import '@fontsource-variable/figtree'
import '@fontsource/anton/latin-400.css'
import '@fontsource/archivo-black/latin-400.css'
import '@fontsource/caveat/latin-700.css'
import Staff from './Staff.jsx'
import './styles.css'

createRoot(document.getElementById('root')).render(<StrictMode><Staff /></StrictMode>)
