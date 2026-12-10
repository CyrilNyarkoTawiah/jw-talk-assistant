import { useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'

/**
 * Collapsible fold — the container IS the card. Head row is the tap target,
 * chevron in a chip that rotates; body animates open/closed with a CSS grid
 * rows transition (smooth both ways, no jump).
 *
 * MODULE-SCOPED memory: fold state survives screen switches for as long as
 * the app runs (cleared on full exit, same policy as scroll memory).
 */
const memory = new Map<string, boolean>()

export default function Collapsible({
  id,
  header,
  children,
  defaultOpen = false,
  className = '',
}: {
  id: string
  header: ReactNode
  children: ReactNode
  defaultOpen?: boolean
  className?: string
}) {
  const [open, setOpen] = useState(() => memory.get(id) ?? defaultOpen)
  const toggle = () =>
    setOpen((o) => {
      memory.set(id, !o)
      return !o
    })
  return (
    <div className={'fold ' + className + (open ? ' open' : '')}>
      <button type="button" className="fold-head" onClick={toggle} aria-expanded={open}>
        <span className="fold-headtext">{header}</span>
        <span className="fold-chev"><ChevronDown size={15} /></span>
      </button>
      <div className="fold-body" aria-hidden={!open}>
        <div className="fold-clip">
          <div className="fold-pad">{children}</div>
        </div>
      </div>
    </div>
  )
}
