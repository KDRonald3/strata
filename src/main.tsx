import { createRoot } from 'react-dom/client'
import { IconContext } from '@phosphor-icons/react'
import { Shell } from './components/Shell'
import './styles.css'
import './dialogs.css'
import './surface.css'
import './chat-panel.css'
import './component-projects.css'

createRoot(document.getElementById('root')!).render(
  <IconContext.Provider value={{ size: 17, weight: 'regular' }}>
    <Shell />
  </IconContext.Provider>,
)
