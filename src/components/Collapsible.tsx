import { useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'

/**
 * Collapsible with MODULE-SCOPED memory: whatever the user expanded or collapsed
 * stays exactly that way while the app runs — even after switching screens or
 * returning from another page (cleared on full exit, same policy as scroll memory).
 */
const memory = new Map<string, boolean>()

export default function Collapsible({
  id,
  header,
  sub,
  children,
  defaultOpen = false,
}: {
  id: string
  header: ReactNode
  sub?: ReactNode
  children: ReactNode
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(() => memory.get(id) ?? defaultOpen)
  const toggle = () =>
    setOpen((o) => {
      memory.set(id, !o)
      return !o
    })
  return (
    <div className={'collap' + (open ? ' open' : '')}>
      <button type="button" className="collap-head" onClick={toggle} aria-expanded={open}>
        <span style={{ flex: 1, minWidth: 0 }}>
          {header}
          {sub && <span className="collap-sub">{sub}</span>}
        </span>
        <ChevronDown size={15} className="collap-chev" />
      </button>
      {open && <div className="collap-body">{children}</div>}
    </div>
  )
}
