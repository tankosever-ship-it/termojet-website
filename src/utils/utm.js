// Рекламні мітки відвідувача.
//
// tj_utm      (sessionStorage) — мітки ЦЬОГО візиту; йдуть із формами (замовлення/консультація/партнерство).
// tj_session  (sessionStorage) — «дотик» цього візиту: перша сторінка, referrer, мітки, рекламні id, час.
// tj_ft       (localStorage)   — перше відоме джерело (не перезаписується).
// tj_lt       (localStorage)   — останнє відоме НЕ пряме джерело (оновлюється лише візитом з мітками/зовнішнім referrer).
//
// Нічого не вигадуємо: якщо міток немає — зберігаємо лише фактичний referrer / його відсутність.
// Мітки зчитуються на першій сторінці візиту — до будь-яких внутрішніх переходів і зміни мови.

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_id', 'utm_term', 'utm_content']
const AD_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid']
const OWN_HOST = /(^|\.)termojet\.com\.ua$/i

// Сховище передаємо функцією: у браузерах із заблокованими даними сайту навіть звернення
// до window.sessionStorage кидає SecurityError — воно має бути всередині try.
const SS = () => window.sessionStorage
const LS = () => window.localStorage
function safeGet(store, key) {
  try { return JSON.parse(store().getItem(key) || 'null') } catch { return null }
}
function safeSet(store, key, value) {
  try { store().setItem(key, JSON.stringify(value)) } catch { /* приватний режим / заблоковано */ }
}
function cleanVal(v, max = 200) {
  return String(v || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}

// Посилання без чужих query-параметрів (лише рекламні мітки) — у логах не має бути зайвого
function stripUrl(href) {
  try {
    const u = new URL(href)
    const out = new URL(u.origin + u.pathname)
    for (const k of [...UTM_KEYS, ...AD_ID_KEYS]) if (u.searchParams.has(k)) out.searchParams.set(k, cleanVal(u.searchParams.get(k)))
    return out.toString()
  } catch { return '' }
}

function externalReferrer() {
  const r = typeof document !== 'undefined' ? document.referrer : ''
  if (!r) return ''
  try {
    const u = new URL(r)
    return OWN_HOST.test(u.hostname) || u.hostname === window.location.hostname ? '' : u.origin + u.pathname
  } catch { return '' }
}

export function captureUTM() {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  const utm = {}, ids = {}
  UTM_KEYS.forEach(k => { const v = cleanVal(params.get(k)); if (v) utm[k] = v })
  AD_ID_KEYS.forEach(k => {
    const v = cleanVal(params.get(k), 600)
    if (/^[A-Za-z0-9_.\-]{4,600}$/.test(v)) ids[k] = v
  })
  const hasCampaign = Object.keys(utm).length > 0 || Object.keys(ids).length > 0

  // Мітки для форм (стара поведінка + utm_id і рекламні id)
  if (hasCampaign) {
    safeSet(SS, 'tj_utm', { ...utm, ...ids })
  }

  let session = safeGet(SS, 'tj_session')
  // Новий візит — або перша сторінка вкладки, або повторний вхід за рекламою посеред візиту
  if (!session || hasCampaign) {
    session = {
      ts: new Date().toISOString(),
      landing: stripUrl(window.location.href),
      referrer: externalReferrer(),
      utm, ids,
    }
    safeSet(SS, 'tj_session', session)

    const meaningful = hasCampaign || !!session.referrer
    if (!safeGet(LS, 'tj_ft')) safeSet(LS, 'tj_ft', session)
    if (meaningful) safeSet(LS, 'tj_lt', session)
  }
}

export function getUTM() {
  return safeGet(SS, 'tj_utm') || {}
}

// Повний набір атрибуції для натискання кнопки Telegram
export function getAttribution() {
  return {
    session: safeGet(SS, 'tj_session') || {},
    first_touch: safeGet(LS, 'tj_ft') || {},
    last_touch: safeGet(LS, 'tj_lt') || {},
  }
}

export { stripUrl }
