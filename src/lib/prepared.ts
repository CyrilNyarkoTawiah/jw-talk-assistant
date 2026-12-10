import { currentWeek, getLang, type AppLang } from './app'

// Prepared weekly studies are generated at build time and stored one file per week.
// Each file matches a weekStart from weekly-registry.json.
const files = import.meta.glob('../data/prepared/*.json', { eager: true }) as Record<string, { default: Prepared }>

export interface PreparedScripture { ref: string; quote: string; use?: string }
export interface PreparedParaNote { num: string; points: string; highlight?: string }
export interface PreparedWTItem {
  num: string; q: string; paras: string; comment: string
  scriptures: PreparedScripture[]; insight?: string; apply?: string
  paraNotes?: PreparedParaNote[]
}
export interface PreparedCBSItem { label: string; q: string; answer: string; scriptures: PreparedScripture[] }
export interface PreparedPicture { url: string; alt: string; cite: string }
export interface PreparedLMItem {
  num: string; title: string; mins: string; kind: string
  answer: string; scriptures: PreparedScripture[]; cite: string
  cbs?: PreparedCBSItem[]
  picture?: PreparedPicture
  pictureQuestions?: PreparedCBSItem[]
}
export interface Prepared {
  weekStart: string
  lang?: 'en' | 'fr'
  lm: { cite: string; sourceUrl: string; items: PreparedLMItem[] }
  wt: { cite: string; sourceUrl: string; article: string; items: PreparedWTItem[]; recap: { q: string; comment: string }[] }
  daily?: { date: string; weekday: string; scripture?: string; ref?: string; comment?: string }[]
}

export function preparedFor(weekStart: string, lang: AppLang = getLang()): Prepared | null {
  for (const path of Object.keys(files)) {
    const data = files[path].default
    if (data.weekStart !== weekStart) continue
    if (((data as any).lang === 'fr' ? 'fr' : 'en') === lang) return data
  }
  return null
}

export function preparedCurrent(lang: AppLang = getLang()): Prepared | null {
  const w = currentWeek()
  return w ? preparedFor(w.weekStart, lang) : null
}
