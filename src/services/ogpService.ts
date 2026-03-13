/**
 * ogpService.ts
 * OGP取得サービス
 * - CapacitorHttp + responseType:'text' で必ず文字列受け取り
 * - DOMParser（WebView標準）でOGP抽出（regex不使用）
 * - Preferences 永続キャッシュ（24時間TTL、最大100件）
 * - inFlight dedup で同一URLの重複リクエスト防止
 */
import { CapacitorHttp } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'

export interface OgpData {
  url: string
  title?: string
  description?: string
  image?: string
  siteName?: string
  cachedAt?: number
}

const CACHE_KEY_PREFIX = 'ogp_'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000  // 24時間
const MAX_CACHE_ENTRIES = 100

const memCache = new Map<string, OgpData | null>()
const inFlight = new Map<string, Promise<OgpData | null>>()

const URL_REGEX = /https?:\/\/[^\s<>"'）】\]]+/gi
const MAX_OGP_PER_MSG = 5

export function extractFirstUrl(text: string): string | null {
  return extractUrls(text)[0] ?? null
}

export function extractUrls(text: string, max = MAX_OGP_PER_MSG): string[] {
  if (text.startsWith('__IMG__') || text.startsWith('__FILE__')) return []
  if (text.startsWith('{"_mid":')) return []
  const matches = [...text.matchAll(URL_REGEX)]
  return matches
    .map(m => m[0].replace(/[.,!?；。、）】\]]+$/, ''))
    .filter((u, i, arr) => arr.indexOf(u) === i)  // dedup
    .slice(0, max)
}

// ── 永続キャッシュ ──────────────────────────────────────
function cacheKey(url: string) {
  // btoa は ASCII 外でエラーになるので encodeURIComponent で安全に
  return CACHE_KEY_PREFIX + encodeURIComponent(url).slice(0, 60)
}

async function loadFromPrefs(url: string): Promise<OgpData | null> {
  try {
    const { value } = await Preferences.get({ key: cacheKey(url) })
    if (!value) return null
    const data: OgpData = JSON.parse(value)
    if (data.cachedAt && Date.now() - data.cachedAt > CACHE_TTL_MS) {
      Preferences.remove({ key: cacheKey(url) })
      return null
    }
    return data
  } catch { return null }
}

async function saveToPrefs(url: string, data: OgpData): Promise<void> {
  try {
    // 上限超えたら一番古いOGPキーを削除
    const { keys } = await Preferences.keys()
    const ogpKeys = keys.filter(k => k.startsWith(CACHE_KEY_PREFIX))
    if (ogpKeys.length >= MAX_CACHE_ENTRIES) {
      await Preferences.remove({ key: ogpKeys[0] })
    }
    await Preferences.set({ key: cacheKey(url), value: JSON.stringify({ ...data, cachedAt: Date.now() }) })
  } catch { /* 保存失敗は無視 */ }
}

// ── DOMParser でOGP抽出 ───────────────────────────────────
function parseOgpWithDom(html: string, url: string): OgpData | null {
  try {
    // </head> の位置を探してそれ以前だけを切り出す
    // DOMParser に渡す前に切らないとNext.js等の巨大HTMLでOOM
    const headEndIdx = html.toLowerCase().indexOf('</head>')
    const headHtml = headEndIdx > 0
      ? html.slice(0, Math.min(headEndIdx + 7, 12000))  // 最大12KB
      : html.slice(0, 8000)
    // 不完全なHTMLでもDOMParserは<head>相当として扱ってくれる
    const parser = new DOMParser()
    const doc = parser.parseFromString(headHtml, 'text/html')

    const getMeta = (selectors: string[]): string | undefined => {
      for (const sel of selectors) {
        const el = doc.querySelector(sel)
        const val = el?.getAttribute('content')?.trim()
        if (val) return val
      }
      return undefined
    }

    const title = getMeta([
      'meta[property="og:title"]',
      'meta[name="twitter:title"]',
    ]) ?? doc.title?.trim() ?? undefined

    const description = getMeta([
      'meta[property="og:description"]',
      'meta[name="twitter:description"]',
      'meta[name="description"]',
    ])

    const image = getMeta([
      'meta[property="og:image"]',
      'meta[name="twitter:image"]',
      'meta[name="twitter:image:src"]',
    ])

    const siteName = getMeta([
      'meta[property="og:site_name"]',
    ]) ?? (() => {
      try { return new URL(url).hostname.replace(/^www\./, '') } catch { return undefined }
    })()

    if (!title && !description) return null
    return { url, title, description, image, siteName }
  } catch { return null }
}

// ── メイン取得 ────────────────────────────────────────────
async function _fetchOgp(url: string): Promise<OgpData | null> {
  // 1. メモリキャッシュ
  if (memCache.has(url)) return memCache.get(url) ?? null

  // 2. 永続キャッシュ
  const persisted = await loadFromPrefs(url)
  if (persisted) {
    memCache.set(url, persisted)
    return persisted
  }

  // 3. ネット取得
  try {
    const res = await CapacitorHttp.get({
      url,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36',
        'Accept': 'text/html',
      },
      // responseType を指定しない → Capacitor はデフォルトで text として返す
      readTimeout: 10000,
      connectTimeout: 6000,
    })

    if (!res || res.status < 200 || res.status >= 400) {
      memCache.set(url, null); return null
    }

    // res.data が string でない（Capacitorが自動JSONパースした）場合
    let html: string
    if (typeof res.data === 'string') {
      html = res.data
    } else if (res.data && typeof res.data === 'object') {
      // オブジェクトになってしまった場合はHTMLではないのでnull
      memCache.set(url, null); return null
    } else {
      memCache.set(url, null); return null
    }

    // HTMLかどうか簡易チェック（先頭200文字だけ見る）
    const preview = html.slice(0, 200).toLowerCase()
    if (!preview.includes('<')) {
      memCache.set(url, null); return null
    }

    // res.data 自体が巨大なのでDOMParserに渡す前にメモリを節約する
    // </head> が見つかればその前だけ、なければ先頭12KBに切る
    const headEnd = html.toLowerCase().indexOf('</head>')
    const htmlForParse = headEnd > 0
      ? html.slice(0, Math.min(headEnd + 7, 12000))
      : html.slice(0, 8000)

    const ogp = parseOgpWithDom(htmlForParse, url)
    memCache.set(url, ogp)
    if (ogp) await saveToPrefs(url, ogp)
    return ogp
  } catch {
    memCache.set(url, null); return null
  }
}

/** 外部向けAPI（重複リクエストdedup付き） */
export async function fetchOgp(url: string): Promise<OgpData | null> {
  if (inFlight.has(url)) return inFlight.get(url)!
  const p = _fetchOgp(url).finally(() => inFlight.delete(url))
  inFlight.set(url, p)
  return p
}

/** OGPキャッシュ全削除（設定画面用） */
export async function clearOgpCache(): Promise<void> {
  memCache.clear()
  const { keys } = await Preferences.keys()
  await Promise.all(keys.filter(k => k.startsWith(CACHE_KEY_PREFIX)).map(k => Preferences.remove({ key: k })))
}
