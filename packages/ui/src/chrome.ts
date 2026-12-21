import {
  Activity,
  Bookmark,
  ChevronRight,
  ChevronsUpDown,
  ClipboardCopy,
  Code,
  Database,
  FolderOpen,
  ListChecks,
  Moon,
  PanelLeft,
  Play,
  Plus,
  RotateCw,
  Search,
  Settings,
  Square,
  Sun,
  Table2,
  TableProperties,
  Unplug,
  WandSparkles,
  createIcons,
} from 'lucide'
import { find } from './dom.js'

export function setupChrome(signal: AbortSignal) {
  createIcons({
    icons: {
      Activity,
      Bookmark,
      ChevronRight,
      ChevronsUpDown,
      ClipboardCopy,
      Code,
      Database,
      FolderOpen,
      ListChecks,
      Moon,
      PanelLeft,
      Play,
      Plus,
      RotateCw,
      Search,
      Settings,
      Square,
      Sun,
      Table2,
      TableProperties,
      Unplug,
      WandSparkles,
    },
    attrs: { 'aria-hidden': 'true' },
  })
  const theme = find(document, '#theme')
  theme.onclick = () => {
    const dark = document.documentElement.classList.toggle('dark')
    theme.setAttribute('aria-pressed', String(dark))
    theme.title = dark ? 'Light mode' : 'Dark mode'
  }
  const workspace = find(document, '#workspace')
  const toggle = find(document, '#toggle')
  const narrow = matchMedia('(max-width: 700px)')
  function collapse(value: boolean) {
    workspace.classList.toggle('collapsed', value)
    toggle.setAttribute('aria-expanded', String(!value))
  }
  collapse(narrow.matches)
  narrow.addEventListener('change', () => collapse(narrow.matches), { signal })
  toggle.onclick = () => collapse(!workspace.classList.contains('collapsed'))
  const picker = find<HTMLDetailsElement>(document, '#database-picker')
  document.addEventListener(
    'click',
    (event) => {
      if (!event.composedPath().includes(picker)) picker.open = false
    },
    { signal }
  )
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape') return
      if (picker.open) {
        picker.open = false
        find(picker, 'summary').focus()
      } else if (narrow.matches && !document.querySelector('dialog[open]')) collapse(true)
    },
    { signal }
  )
  return () => {
    if (narrow.matches) collapse(true)
  }
}
