import { useEffect, useState, createContext, useContext, ReactNode } from 'react'
import registryData from '../data/weekly-registry.json'

export interface WeekEntry {
  weekStart: string
  weekEnd: string
  language: string
  lifeAndMinistry: { publication: string; sourceUrl: string; sections: string[] }
  watchtower: { publication: string; articleTitle: string; studyDate: string; sourceUrl: string }
  meetingsHub: string
  dailyText: string
}

const registry = registryData as { version: number; note: string; weeks: WeekEntry[] }

/** Monday of the week containing the given date. */
export function weekStartOf(d: Date): string {
  const day = (d.getDay() + 6) % 7 // Monday = 0
  const monday = new Date(d)
  monday.setDate(d.getDate() - day)
  return monday.toISOString().slice(0, 10)
}

export function currentWeek(): WeekEntry | undefined {
  const ws = weekStartOf(new Date())
  return registry.weeks.find((w) => w.weekStart === ws)
    ?? registry.weeks[registry.weeks.length - 1]
}

export function isCurrent(entry: WeekEntry): boolean {
  return entry.weekStart === weekStartOf(new Date())
}

/**
 * A week unlocks on the FRIDAY before it begins (weeks run Monday–Sunday,
 * so unlock day = weekStart minus 3 days). Only the current and next weeks
 * are normally unlocked; further weeks stay locked to keep people preparing
 * one week at a time, not gulping the whole month.
 */
export function isWeekUnlocked(weekStart: string): boolean {
  const [y, m, d] = weekStart.split('-').map(Number)
  if (!y || !m || !d) return true
  const unlock = new Date(Date.UTC(y, m - 1, d - 3)) // the Friday before
  const now = new Date()
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return today >= unlock.getTime()
}

export function allWeeks(): WeekEntry[] {
  return registry.weeks
}

export const JW_LINKS = {
  dailyText: 'https://wol.jw.org/en/wol/dt/r1/lp-e',
  nwtBible: 'https://www.jw.org/en/library/bible/nwt/books/',
  studyBible: 'https://www.jw.org/en/library/bible/study-bible/books/',
  meetingWorkbook: 'https://www.jw.org/en/library/jw-meeting-workbook/',
  magazines: 'https://www.jw.org/en/library/magazines/',
  library: 'https://www.jw.org/en/library/',
  jwOrg: 'https://www.jw.org/',
}

/* ---------- theme ---------- */
const ThemeCtx = createContext<{ theme: string; toggle: () => void }>({ theme: 'light', toggle: () => {} })
export const useTheme = () => useContext(ThemeCtx)

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState(() => localStorage.getItem('jwtalk_theme') ?? 'light')
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('jwtalk_theme', theme)
  }, [theme])
  const toggle = () => setTheme((t) => (t === 'light' ? 'dark' : 'light'))
  return <ThemeCtx.Provider value={{ theme, toggle }}>{children}</ThemeCtx.Provider>
}

/* ---------- generic localStorage-backed collection ---------- */
export interface LibraryItem {
  id: string
  title: string
  category: string
  created: string
  body?: string
  outline?: string
}

export function useLibrary<T extends LibraryItem = LibraryItem>() {
  const [items, setItems] = useState<T[]>(() => {
    try { return JSON.parse(localStorage.getItem('jwtalk_library') ?? '[]') } catch { return [] }
  })
  const save = (items: T[]) => {
    setItems(items)
    localStorage.setItem('jwtalk_library', JSON.stringify(items))
  }
  const add = (item: Omit<T, 'id' | 'created'> & { id?: string }) => {
    const full = { ...item, id: item.id ?? crypto.randomUUID(), created: new Date().toISOString() } as T
    save([full, ...items])
    return full
  }
  const remove = (id: string) => save(items.filter((x) => x.id !== id))
  return { items, add, remove, save }
}

export function weekRange(w: { weekStart: string; weekEnd: string }): string {
  const M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
  const [sy, sm, sd] = w.weekStart.split('-').map(Number)
  const [ey, em, ed] = w.weekEnd.split('-').map(Number)
  const a = `${sd} ${M[sm - 1]}`
  const b = `${ed} ${M[em - 1]}`
  return sy === ey ? `${a} – ${b} ${ey}` : `${a} ${sy} – ${b} ${ey}`
}

/* ---- language (content language: English | French) ---- */
export type AppLang = 'en' | 'fr' | 'tw'

const LANGS: AppLang[] = ['en', 'fr', 'tw']

export function getLang(): AppLang {
  try {
    const v = localStorage.getItem('jwtalk_lang')
    return (LANGS as string[]).includes(v ?? '') ? (v as AppLang) : 'en'
  } catch { return 'en' }
}

export function setLang(l: AppLang) {
  try { localStorage.setItem('jwtalk_lang', l) } catch { /* ignore */ }
  location.reload()
}

/**
 * Rewrite an English WOL/jw.org URL into the active language.
 * Same doc ids everywhere; routes: French r30/lp-f, Twi r33/lp-tw.
 * The Twi daily-text page is not published, so dt links stay English in Twi mode.
 */
export function localizedUrl(url: string, lang: AppLang): string {
  if (!url || lang === 'en') return url
  if (lang === 'fr') {
    return url
      .replace('/en/wol/d/r1/lp-e/', '/fr/wol/d/r30/lp-f/')
      .replace('/en/wol/pc/r1/lp-e/', '/fr/wol/pc/r30/lp-f/')
      .replace('/en/wol/mp/r1/lp-e/', '/fr/wol/mp/r30/lp-f/')
      .replace('/en/wol/b/r1/lp-e/', '/fr/wol/b/r30/lp-f/')
      .replace('https://www.jw.org/en/', 'https://www.jw.org/fr/')
  }
  // tw
  return url
    .replace('/en/wol/dt/r1/lp-e/', '/en/wol/dt/r1/lp-e/') // no Twi daily-text page
    .replace('/en/wol/d/r1/lp-e/', '/tw/wol/d/r33/lp-tw/')
    .replace('/en/wol/pc/r1/lp-e/', '/tw/wol/pc/r33/lp-tw/')
    .replace('/en/wol/mp/r1/lp-e/', '/tw/wol/mp/r33/lp-tw/')
    .replace('/en/wol/b/r1/lp-e/', '/tw/wol/b/r33/lp-tw/')
    .replace('https://www.jw.org/en/', 'https://www.jw.org/tw/')
}
