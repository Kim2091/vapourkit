import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './index.css'
import { previewPorts } from './utils/previewPort'

declare const __APP_VERSION__: string
document.title = `Vapourkit v${__APP_VERSION__}`

// Listen for the preview's playback port from the start. Created on first
// use, the registry missed the port of the first preview opened after launch
// (it arrives before the open's reply), so that preview waited 5 s and then
// could not play.
previewPorts()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)