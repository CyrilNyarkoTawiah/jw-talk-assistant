/**
 * Visitor tracking v2 — named users only, per-page dwell time.
 *
 * Privacy model (one sentence you can say out loud): the app remembers its own
 * random id so it can count visits; it never sends your IP, location or identity,
 * and it only knows your name if you typed one in the profile.
 *
 * Lifecycle: the app shell only mounts after the required name screen, so every
 * beacon carries a name. Each route change opens a page-view; leaving the page
 * or minimising the app closes it with the seconds spent there.
 */

import { APP_VERSION } from './version'

export const TRACK_URL = 'https://jwtalk-worker.cyrilnt.workers.dev/track'

const ID_KEY = 'jwtalk_visitor_id'
const ACTIVE_KEY = 'jwtalk_last_active'
const SESSION_GAP_MS = 30 * 60 * 1000
const MAX_SECS = 1800 // a page view never counts more than 30 minutes

export function visitorId(): string {
  let id = ''
  try { id = localStorage.getItem(ID_KEY) ?? '' } catch { return '' }
  if (!id) {
    id = (crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`)
    try { localStorage.setItem(ID_KEY, id) } catch { return '' }
  }
  return id
}

function send(payload: Record<string, unknown>) {
  if (!TRACK_URL) return
  try {
    const body = JSON.stringify(payload)
    // text/plain is CORS-safelisted: no preflight, so beacons survive reloads
    const blob = new Blob([body], { type: 'text/plain;charset=UTF-8' })
    if (navigator.sendBeacon?.(TRACK_URL, blob)) return
    void fetch(TRACK_URL, { method: 'POST', body, keepalive: true })
  } catch { /* tracking must never break the app */ }
}

function isSessionStart(): boolean {
  try {
    const last = Number(localStorage.getItem(ACTIVE_KEY) || 0)
    return !last || Date.now() - last > SESSION_GAP_MS
  } catch { return true }
}

function markActive() {
  try { localStorage.setItem(ACTIVE_KEY, String(Date.now())) } catch { /* ignore */ }
}

let current: { vid: string; page: string; start: number } | null = null

/** Open a page-view (call on every route change). Closes the previous one. */
export function startPageView(page: string) {
  try {
    closePageView()
    const vid = (crypto.randomUUID?.() ?? `pv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`).slice(0, 40)
    current = { vid, page: page.slice(0, 120), start: Date.now() }
    const sessionStart = isSessionStart() // read BEFORE marking active
    markActive()
    send({
      id: visitorId(),
      name: (localStorage.getItem('jwtalk_user') || '').slice(0, 40),
      page: current.page,
      v: APP_VERSION,
      vid,
      s: sessionStart ? 1 : 0,
    })
  } catch { /* never break the app */ }
}

/** Close the current page-view, reporting the seconds spent on it. */
export function closePageView() {
  try {
    if (!current) return
    const secs = Math.min(MAX_SECS, Math.max(0, Math.round((Date.now() - current.start) / 1000)))
    send({ vid: current.vid, secs })
    current = null
  } catch { /* never break the app */ }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') closePageView()
    else markActive()
  })
  window.addEventListener('pagehide', closePageView)
}
