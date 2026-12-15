// Кнопка Telegram з атрибуцією (TELEGRAM-ATTRIBUTION-TZ.md).
//
// Клік → dataLayer 'telegram_click' (єдиний відправник цієї події — код сайту; GTM лише
// пересилає її в GA4) → POST /api/tg/click → https://t.me/termojet_ua_bot?start=tmj_<токен>.
// Сервер недоступний / довго думає → відкриваємо звичайне посилання ?start=termojet
// (звернення прийметься без атрибуції), Telegram відкривається за будь-яких умов.

import { getAttribution, stripUrl } from './utm'

export const DEFAULT_TG = 'https://t.me/termojet_ua_bot?start=termojet'
const API = import.meta.env.VITE_BASE_URL !== '/' ? null : '/api'
const TIMEOUT_MS = 2000

// Посилання з налаштувань (може бути @username / повний URL / порожнє)
export function telegramHref(setting) {
  const tg = String(setting || '').trim() || DEFAULT_TG
  return tg.startsWith('http') ? tg : `https://t.me/${tg.replace(/^@/, '')}`
}

function cookie(name) {
  const m = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/[.$?*|{}()[\]\\/+^]/g, '\\$&') + '=([^;]*)'))
  return m ? decodeURIComponent(m[1]) : ''
}

// GA4 client_id з cookie _ga ("GA1.1.123456789.1700000000" → "123456789.1700000000").
// Немає cookie (заблоковано / немає згоди) → порожньо; штучний id не створюємо.
function gaClientId() {
  const parts = cookie('_ga').split('.')
  return parts.length >= 4 ? `${parts[2]}.${parts[3]}` : ''
}

// session_id з cookie _ga_<ID>: старий формат "GS1.1.1700000000.5.1…", новий "GS2.1.s1700000000$o5$g1…"
function gaSessionId() {
  const m = document.cookie.match(/(?:^|; )_ga_[A-Z0-9]+=([^;]*)/)
  if (!m) return ''
  const v = decodeURIComponent(m[1])
  const gs2 = v.match(/(?:^|[.$])s(\d{9,12})(?:\$|$)/)
  if (gs2) return gs2[1]
  const p = v.split('.')
  return p.length > 2 && /^\d{9,12}$/.test(p[2]) ? p[2] : ''
}

function eventId() {
  try { return crypto.randomUUID() } catch { return `${Date.now()}-${Math.random().toString(36).slice(2)}` }
}

function isMobile() {
  return /Android|iPhone|iPad|iPod|Mobile|FBAN|FBAV|Instagram/i.test(navigator.userAgent) ||
    (window.matchMedia && window.matchMedia('(pointer: coarse)').matches)
}

async function requestLink(payload) {
  if (!API) return null
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const r = await fetch(`${API}/tg/click`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    })
    if (!r.ok) return null
    const j = await r.json()
    return typeof j.url === 'string' && /^https:\/\/t\.me\/[A-Za-z0-9_]+\?start=tmj_[A-Za-z0-9_-]+$/.test(j.url) ? j.url : null
  } catch { return null } finally { clearTimeout(t) }
}

let pending = false

/**
 * Обробник onClick для посилання на Telegram.
 * @param {MouseEvent} e
 * @param {{placement: string, lang: string, fallback: string}} opts
 *   fallback — звичайне посилання (з налаштувань), коли атрибуція недоступна.
 */
export async function openTelegram(e, { placement, lang, fallback }) {
  // Ctrl/⌘-клік, середня кнопка — не заважаємо браузеру (відкриється звичайне посилання)
  if (e && (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1)) return
  if (e) e.preventDefault()
  if (pending) return // подвійний клік: один токен
  pending = true
  const el = e && e.currentTarget
  if (el && el.setAttribute) el.setAttribute('aria-busy', 'true') // короткий стан «відкриваємо…»

  const id = eventId()
  try {
    window.dataLayer = window.dataLayer || []
    window.dataLayer.push({ event: 'telegram_click', event_id: id, link_placement: placement, page_language: lang })
  } catch { /* аналітика ніколи не блокує перехід */ }

  // Десктоп: вікно відкриваємо одразу (у межах кліку), інакше браузер заблокує його після await.
  // Мобільні й вбудовані браузери (Instagram/Facebook) — перехід у тій самій вкладці відкриває застосунок.
  let win = null
  if (!isMobile()) {
    try { win = window.open('', '_blank'); if (win) win.opener = null } catch { win = null }
  }

  let url = null
  try {
    const { session, first_touch, last_touch } = getAttribution()
    url = await requestLink({
      placement, lang, event_id: id,
      page_url: stripUrl(window.location.href),
      session, first_touch, last_touch,
      ga_client_id: gaClientId(),
      ga_session_id: gaSessionId(),
    })
  } catch { /* будь-яка помилка → звичайне посилання */ } finally {
    pending = false
    if (el && el.removeAttribute) el.removeAttribute('aria-busy')
    const target = url || fallback || DEFAULT_TG
    if (win && !win.closed) win.location.href = target
    else window.location.href = target
  }
}
