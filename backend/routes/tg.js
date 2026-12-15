// Атрибуція звернень у Telegram-чаті (див. TELEGRAM-ATTRIBUTION-TZ.md).
//
// Сайт:  POST /api/tg/click  → запис натискання + токен → https://t.me/<bot>?start=tmj_<токен>
// Бот (tjheatpump/server-php/tg-webhook.php, спільний @termojet_ua_bot), заголовок X-TG-Secret:
//        POST /api/tg/start  — /start (з токеном чи без) → звернення (tg_leads)
//        POST /api/tg/lead   — перша змістовна дія клієнта → telegram_lead (один раз)
//        POST /api/tg/phone  — клієнт поділився номером → дописати в звернення, CRM
// Адмінка: GET /api/tg/leads, GET /api/tg/stats
//
// Принципи: нічого не вигадуємо (немає міток → «джерело не визначено»); у GA4 не йде
// жодних персональних даних; збої GA4/CRM ніколи не ламають відповідь боту.

const express = require('express')
const crypto = require('crypto')
const db = require('../db')
const { requireAdmin } = require('./auth')
const { notifyLead, esc } = require('../telegram')

const router = express.Router()

const BOT_USERNAME = process.env.TG_BOT_USERNAME || 'termojet_ua_bot'
const ATTR_SECRET = process.env.TG_ATTR_SECRET || ''
const CRM_URL = process.env.CRM_LEADS_URL || 'https://crm.tjheatpump.com.ua/api/leads'
const CRM_SECRET = process.env.CRM_LEAD_SECRET || ''

// Спільний бот обслуговує два сайти; сайт звернення визначає префікс токена.
const SITES = {
  termojet: {
    prefix: 'tmj_', url: 'https://termojet.com.ua', host: 'termojet.com.ua',
    langs: ['uk', 'en', 'pl', 'ro', 'de', 'fr'],
    title: '🔵 <b>Termojet — звернення в Telegram</b>',
    ga4: { id: process.env.GA4_MEASUREMENT_ID || '', secret: process.env.GA4_API_SECRET || '' },
    thread: undefined, // дефолтний топік notifyLead — 🔵 169
  },
  tjheatpump: {
    prefix: 'tjh_', url: 'https://tjheatpump.com.ua', host: 'tjheatpump.com.ua',
    langs: ['uk', 'en'],
    title: '🟠 <b>TJ Heat Pumps — звернення в Telegram</b>',
    ga4: { id: process.env.GA4_TJ_MEASUREMENT_ID || '', secret: process.env.GA4_TJ_API_SECRET || '' },
    thread: process.env.TELEGRAM_TJ_THREAD_ID || '168',
  },
}
const siteOf = key => SITES[key] || SITES.termojet
const TOKEN_RE = /^(tmj|tjh)_[A-Za-z0-9_-]{22}$/
const TOKEN_TTL_DAYS = 30
const CLICK_RETENTION_DAYS = 90 // натискання без звернення

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_id', 'utm_content', 'utm_term']
const AD_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid']

// ── Очищення вхідних даних ───────────────────────────────────────────────────
function clean(v, max = 200) {
  if (v == null) return ''
  return String(v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}
function cleanAdId(v) {
  const s = clean(v, 600)
  return /^[A-Za-z0-9_.\-]{4,600}$/.test(s) ? s : ''
}
// Лише наш домен або зовнішній http(s); у query лишаємо тільки рекламні мітки.
function cleanUrl(v, { keepQuery = true, max = 500 } = {}) {
  const s = clean(v, 2000)
  if (!s) return ''
  try {
    const u = new URL(s)
    if (!/^https?:$/.test(u.protocol)) return ''
    const out = new URL(u.origin + u.pathname)
    if (keepQuery) {
      for (const k of [...UTM_KEYS, ...AD_ID_KEYS]) {
        if (u.searchParams.has(k)) out.searchParams.set(k, clean(u.searchParams.get(k), 200))
      }
    }
    return out.toString().slice(0, max)
  } catch { return '' }
}
function pick(obj, keys, fn) {
  const out = {}
  if (!obj || typeof obj !== 'object') return out
  for (const k of keys) {
    const v = fn(obj[k])
    if (v) out[k] = v
  }
  return out
}
// «Дотик» — вхід на сайт: { ts, landing, referrer, utm, ids }
function cleanTouch(t) {
  if (!t || typeof t !== 'object') return {}
  const touch = {
    ts: clean(t.ts, 40),
    landing: cleanUrl(t.landing),
    referrer: cleanUrl(t.referrer, { keepQuery: false, max: 300 }),
    utm: pick(t.utm, UTM_KEYS, v => clean(v, 200)),
    ids: pick(t.ids, AD_ID_KEYS, cleanAdId),
  }
  return touch.landing || touch.referrer || Object.keys(touch.utm).length || Object.keys(touch.ids).length ? touch : {}
}
function parseJSON(s) { try { return JSON.parse(s || '{}') } catch { return {} } }
const nowIso = () => new Date().toISOString()
// Час події від бота (unix-секунди; для подій із черги — фактичний час, а не час дозасилання)
function eventIso(at) {
  const n = Number(at)
  if (Number.isFinite(n) && n > 1.6e9 && n < Date.now() / 1000 + 300) return new Date(n * 1000).toISOString()
  return nowIso()
}

// ── Опис джерела для людей (картка менеджеру, CRM) ───────────────────────────
function hostOf(url) { try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' } }

// Повертає { source, campaign } для «дотику» або null, якщо даних немає взагалі.
function describeTouch(t, site) {
  if (!t || typeof t !== 'object') return null
  const utm = t.utm || {}, ids = t.ids || {}
  if (utm.utm_source || utm.utm_medium || utm.utm_campaign) {
    const src = [utm.utm_source || '?', utm.utm_medium || '?'].join(' / ')
    const extra = ids.gclid || ids.gbraid || ids.wbraid ? ' + gclid' : ids.fbclid ? ' + fbclid' : ''
    return { source: src + extra, campaign: utm.utm_campaign || '' }
  }
  // Автомітки без ручних UTM — називаємо платформу, кампанію не вигадуємо
  if (ids.gclid || ids.gbraid || ids.wbraid) return { source: 'Google Ads (автомітка gclid, без UTM)', campaign: '' }
  if (ids.fbclid) return { source: 'Facebook/Instagram (fbclid, без UTM)', campaign: '' }
  const ref = hostOf(t.referrer)
  if (ref && ref !== siteOf(site).host) return { source: `перехід з ${ref}`, campaign: '' }
  return null
}

function pathOf(url) { try { const u = new URL(url); return u.pathname } catch { return '' } }

// Атрибуція звернення: з чого саме прийшов клієнт, що натиснув кнопку
function attribution(lead, click) {
  const statusText = {
    no_token: 'джерело не визначено (бот відкрито без посилання з сайту)',
    unknown_token: 'джерело не визначено (невідоме посилання)',
    expired: `джерело не визначено (посилання старше ${TOKEN_TTL_DAYS} днів)`,
    reused_token: 'джерело не підтверджено (посиланням уже скористалася інша людина)',
  }
  if (lead.attribution_status !== 'confirmed' || !click) {
    return { confirmed: false, source: statusText[lead.attribution_status] || 'джерело не визначено', campaign: '', page: '' }
  }
  const session = { landing: click.landing_url, referrer: click.referrer, utm: parseJSON(click.utm), ids: parseJSON(click.ad_ids) }
  const cur = describeTouch(session, lead.site)
  const last = describeTouch(parseJSON(click.last_touch), lead.site)
  const first = describeTouch(parseJSON(click.first_touch), lead.site)
  let source, campaign = ''
  if (cur) ({ source, campaign } = cur)
  else if (last) { source = `прямий захід (раніше: ${last.source})`; campaign = last.campaign }
  else source = 'прямий перехід'
  return {
    confirmed: true,
    source, campaign,
    page: pathOf(click.page_url),
    landing: pathOf(click.landing_url),
    first: first && first.source !== (cur || last || {}).source ? first.source : '',
    lang: click.lang,
  }
}

// Сторінка для менеджера: «головна» замість «/», посилання, по якому можна клікнути
const LANG_PREFIX = /^\/(en|pl|ro|de|fr)\/?$/
function pageLink(path, site) {
  if (!path) return ''
  let label
  if (path === '/') label = 'головна'
  else if (LANG_PREFIX.test(path)) label = `головна (${path.replace(/\//g, '').toUpperCase()})`
  else { try { label = decodeURIComponent(path) } catch { label = path } }
  return `<a href="${esc(siteOf(site).url + path)}">${esc(label)}</a>`
}

const SERVICE_TEXT = { consult: 'Консультація', write_manager: 'Написати менеджеру' }

function managerCard(lead, a) {
  const lines = [`📊 <b>Звідки клієнт</b> · звернення #${lead.id}`, `Джерело: ${esc(a.source)}`]
  if (a.campaign) lines.push(`Кампанія: ${esc(a.campaign)}`)
  if (a.page) lines.push(`Кнопка на сторінці: ${pageLink(a.page, lead.site)}`)
  if (a.landing && a.landing !== a.page) lines.push(`Вхід на сайт: ${pageLink(a.landing, lead.site)}`)
  if (a.first) lines.push(`Перший візит: ${esc(a.first)}`)
  return lines.join('\n')
}

function summaryText(lead, a) {
  const who = [lead.tg_name, lead.tg_username ? '@' + lead.tg_username : ''].filter(Boolean).join(' ') || `id ${lead.tg_user_id}`
  const lines = [
    `${siteOf(lead.site).title} #${lead.id}`,
    `🕒 ${new Date(lead.lead_at || lead.start_at).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' })}`,
    `👤 ${esc(who)}${lead.phone ? ' · 📞 ' + esc(lead.phone) : ''}`,
    `📊 ${esc(a.source)}`,
  ]
  if (a.campaign) lines.push(`🎯 ${esc(a.campaign)}`)
  if (a.page) lines.push(`📄 ${pageLink(a.page, lead.site)}`)
  if (lead.service) lines.push(`🧩 ${esc(SERVICE_TEXT[lead.service] || lead.service)}`)
  return lines.join('\n')
}

// ── GA4 Measurement Protocol ─────────────────────────────────────────────────
// Лише коли є справжній client_id із сайту — штучний не створюємо (ТЗ, розд. 9).
async function sendGA4(name, click, lead, atIso) {
  const { id: GA4_ID, secret: GA4_SECRET } = siteOf(lead.site).ga4
  if (!GA4_ID || !GA4_SECRET || !click || !click.ga_client_id) return false
  const params = {
    engagement_time_msec: 1,
    attribution_status: lead.attribution_status,
    page_location: click.page_url ? click.page_url.split('?')[0] : '',
    language: click.lang || '',
    link_placement: click.placement || '',
  }
  if (click.ga_session_id) params.session_id = click.ga_session_id
  const body = { client_id: click.ga_client_id, events: [{ name, params }] }
  const ts = Date.parse(atIso)
  if (Number.isFinite(ts) && Date.now() - ts < 71 * 3600 * 1000) body.timestamp_micros = ts * 1000
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 5000)
    const r = await fetch(
      `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(GA4_ID)}&api_secret=${encodeURIComponent(GA4_SECRET)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal }
    ).finally(() => clearTimeout(t))
    return r.ok
  } catch (e) {
    console.error(`GA4 MP ${name} failed:`, e.message)
    return false
  }
}

function gaInBackground(name, flagCol, lead, click, atIso) {
  if (!click || !click.ga_client_id || lead[flagCol]) return
  sendGA4(name, click, lead, atIso).then(ok => {
    if (ok) db.prepare(`UPDATE tg_leads SET ${flagCol} = 1 WHERE id = ?`).run(lead.id)
  }).catch(() => {})
}

// ── CRM (із повторними спробами; база сайту — первинне джерело) ──────────────
const CRM_RETRY_MS = [0, 60 * 1000, 5 * 60 * 1000]

async function postCRM(payload) {
  const headers = { 'Content-Type': 'application/json' }
  if (CRM_SECRET) headers['X-Lead-Secret'] = CRM_SECRET
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 8000)
  try {
    const r = await fetch(CRM_URL, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
  } finally { clearTimeout(t) }
}

// CRM приймає лише створення (без оновлення), тому один пуш на звернення:
// одразу, якщо номер уже є; інакше — коли клієнт поділиться номером, але не пізніше ніж за 10 хв.
const CRM_WAIT_PHONE_MS = 10 * 60 * 1000
const crmTimers = new Map()   // leadId → { h, due, attempt }
const crmInFlight = new Set()
function syncCRM(leadId, delayMs = 0, attempt = 0) {
  if (crmInFlight.has(leadId)) return
  const t = crmTimers.get(leadId)
  if (t) {
    if (t.attempt > 0 || t.due <= Date.now() + delayMs) return // уже заплановано не пізніше
    clearTimeout(t.h)
  }
  const h = setTimeout(() => runCRM(leadId, attempt), delayMs)
  crmTimers.set(leadId, { h, due: Date.now() + delayMs, attempt })
}
async function runCRM(leadId, attempt) {
  crmTimers.delete(leadId)
  if (crmInFlight.has(leadId)) return
  crmInFlight.add(leadId)
  try {
    const lead = db.prepare('SELECT * FROM tg_leads WHERE id = ?').get(leadId)
    if (!lead || lead.crm_synced_at || !lead.lead_at) return
    const click = lead.click_id ? db.prepare('SELECT * FROM tg_clicks WHERE id = ?').get(lead.click_id) : null
    const a = attribution(lead, click)
    const utm = click ? parseJSON(click.utm) : {}
    const ids = click ? parseJSON(click.ad_ids) : {}
    const msg = [
      `Звернення в Telegram #${lead.id}${lead.tg_username ? ' · @' + lead.tg_username : ''} · TG ID ${lead.tg_user_id}`,
      `Джерело: ${a.source}`,
      a.campaign && `Кампанія: ${a.campaign}`,
      a.page && `Сторінка: ${siteOf(lead.site).url}${a.page}`,
      Object.keys(utm).length && `UTM: ${Object.entries(utm).map(([k, v]) => `${k.replace('utm_', '')}=${v}`).join(' · ')}`,
      Object.keys(ids).length && `Рекламні id: ${Object.entries(ids).map(([k, v]) => `${k}=${v}`).join(' · ')}`,
      lead.service && `Послуга: ${SERVICE_TEXT[lead.service] || lead.service}`,
    ].filter(Boolean).join('\n')
    try {
      await postCRM({
        type: 'consultation',
        name: lead.tg_name || (lead.tg_username ? '@' + lead.tg_username : `Telegram ${lead.tg_user_id}`),
        phone: lead.phone || '',
        email: '',
        source: `${siteOf(lead.site).host} · Telegram${utm.utm_source ? ` · ${utm.utm_source}` : ''}`,
        message: msg,
      })
      db.prepare("UPDATE tg_leads SET crm_synced_at = ?, crm_error = '' WHERE id = ?").run(nowIso(), leadId)
    } catch (e) {
      db.prepare('UPDATE tg_leads SET crm_error = ? WHERE id = ?').run(clean(e.message, 200), leadId)
      crmInFlight.delete(leadId)
      if (attempt + 1 < CRM_RETRY_MS.length) syncCRM(leadId, CRM_RETRY_MS[attempt + 1], attempt + 1)
      else {
        const l = db.prepare('SELECT site FROM tg_leads WHERE id = ?').get(leadId) || {}
        notifyLead(`⚠️ Звернення в Telegram #${leadId} не потрапило в CRM після ${CRM_RETRY_MS.length} спроб (${esc(e.message)}). Дані збережено: termojet.com.ua/admin/utm`, siteOf(l.site).thread)
      }
    }
  } finally {
    crmInFlight.delete(leadId)
  }
}

// ── Ідемпотентність подій бота ───────────────────────────────────────────────
// true → подію з таким ключем уже обробляли (повторна доставка / дозасилання з черги)
// Викликати всередині тієї ж транзакції, що й запис: збій запису → відкат → повтор із черги бота спрацює.
function seen(kind, updateId) {
  const id = clean(updateId, 40)
  if (!id) return false
  const r = db.prepare('INSERT OR IGNORE INTO tg_updates (update_key, created_at) VALUES (?, ?)').run(`${kind}:${id}`, nowIso())
  return r.changes === 0
}

function latestLead(tgUserId) {
  return db.prepare('SELECT * FROM tg_leads WHERE tg_user_id = ? ORDER BY id DESC LIMIT 1').get(tgUserId)
}

function requireBot(req, res, next) {
  if (!ATTR_SECRET) return res.status(503).json({ error: 'attribution disabled' })
  const got = Buffer.from(String(req.get('X-TG-Secret') || ''))
  const want = Buffer.from(ATTR_SECRET)
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(403).json({ error: 'forbidden' })
  next()
}

// ── Сайт: натискання кнопки ──────────────────────────────────────────────────
router.post('/click', (req, res) => {
  const b = req.body || {}
  const session = cleanTouch(b.session)
  const siteKey = SITES[b.site] ? b.site : 'termojet'
  const site = SITES[siteKey]
  const token = site.prefix + crypto.randomBytes(16).toString('base64url')
  const now = new Date()
  const gaClient = clean(b.ga_client_id, 60)
  const gaSession = clean(b.ga_session_id, 30)
  db.prepare(`
    INSERT INTO tg_clicks (token, site, created_at, expires_at, lang, placement, page_url, landing_url, referrer,
      utm, ad_ids, first_touch, last_touch, ga_client_id, ga_session_id, event_id, user_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    token, siteKey, now.toISOString(), new Date(now.getTime() + TOKEN_TTL_DAYS * 864e5).toISOString(),
    site.langs.includes(b.lang) ? b.lang : '',
    clean(b.placement, 40),
    cleanUrl(b.page_url),
    session.landing || '', session.referrer || '',
    JSON.stringify(session.utm || {}), JSON.stringify(session.ids || {}),
    JSON.stringify(cleanTouch(b.first_touch)), JSON.stringify(cleanTouch(b.last_touch)),
    /^\d{5,20}\.\d{5,20}$/.test(gaClient) ? gaClient : '',
    /^\d{6,20}$/.test(gaSession) ? gaSession : '',
    clean(b.event_id, 64),
    clean(req.get('user-agent'), 160),
  )
  res.json({ url: `https://t.me/${BOT_USERNAME}?start=${token}`, token })
})

// ── Бот: /start ──────────────────────────────────────────────────────────────
router.post('/start', requireBot, (req, res) => {
  const b = req.body || {}
  const tgUserId = clean(b.tg_user_id, 20)
  if (!/^\d+$/.test(tgUserId)) return res.status(400).json({ error: 'tg_user_id' })
  const at = eventIso(b.at)
  const raw = clean(b.token, 64)
  const name = clean(b.name, 120)
  const username = clean(b.username, 64).replace(/^@/, '')
  // Сайт для звернення без токена (?start=termojet / ?start=tjheatpump); з токеном — сайт натискання
  const botSite = SITES[b.site] ? b.site : 'termojet'

  const result = db.transaction(() => {
    if (seen('start', b.update_id)) return { duplicate: true }
    const create = (status, clickId, site = botSite) => {
      const r = db.prepare(`
        INSERT INTO tg_leads (click_id, site, attribution_status, tg_user_id, tg_name, tg_username, start_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(clickId, site, status, tgUserId, name, username, at)
      return { lead: db.prepare('SELECT * FROM tg_leads WHERE id = ?').get(r.lastInsertRowid), isNew: true }
    }
    if (raw) {
      if (!TOKEN_RE.test(raw)) return create('unknown_token', null)
      const click = db.prepare('SELECT * FROM tg_clicks WHERE token = ?').get(raw)
      if (!click) return create('unknown_token', null)
      if (click.used_by_tg_id === tgUserId) {
        // Повторний /start тим самим посиланням — те саме звернення
        const lead = db.prepare('SELECT * FROM tg_leads WHERE click_id = ?').get(click.id)
        if (lead) return { lead, isNew: false }
      }
      if (click.used_by_tg_id && click.used_by_tg_id !== tgUserId) return create('reused_token', null, click.site)
      if (Date.parse(click.expires_at) < Date.parse(at)) return create('expired', null, click.site)
      db.prepare('UPDATE tg_clicks SET used_by_tg_id = ?, used_at = ? WHERE id = ?').run(tgUserId, at, click.id)
      return create('confirmed', click.id, click.site)
    }
    // /start без токена: існуючий клієнт → без нового звернення (це не новий перехід)
    const prev = latestLead(tgUserId)
    if (prev) return { lead: prev, isNew: false }
    return create('no_token', null)
  })()

  if (result.duplicate) {
    const l = latestLead(tgUserId)
    return res.json({ duplicate: true, lead_id: l ? l.id : null, attribution_status: l ? l.attribution_status : null })
  }
  const { lead, isNew } = result
  // ім'я/username могли змінитись — оновлюємо, історію атрибуції не чіпаємо
  if (!isNew && (name || username)) {
    db.prepare('UPDATE tg_leads SET tg_name = COALESCE(NULLIF(?, \'\'), tg_name), tg_username = COALESCE(NULLIF(?, \'\'), tg_username) WHERE id = ?')
      .run(name, username, lead.id)
  }
  if (isNew && lead.click_id) {
    const click = db.prepare('SELECT * FROM tg_clicks WHERE id = ?').get(lead.click_id)
    gaInBackground('telegram_start', 'ga_start_sent', lead, click, at)
  }
  const click = lead.click_id ? db.prepare('SELECT lang FROM tg_clicks WHERE id = ?').get(lead.click_id) : null
  res.json({ lead_id: lead.id, site: lead.site, attribution_status: lead.attribution_status, is_new: isNew, lang: click ? click.lang : '' })
})

// ── Бот: перша змістовна дія ─────────────────────────────────────────────────
router.post('/lead', requireBot, (req, res) => {
  const b = req.body || {}
  const tgUserId = clean(b.tg_user_id, 20)
  if (!/^\d+$/.test(tgUserId)) return res.status(400).json({ error: 'tg_user_id' })
  const at = eventIso(b.at)
  const phone = clean(b.phone, 30)
  const r = db.transaction(() => {
    if (seen('lead', b.update_id)) return { duplicate: true }
    const lead = latestLead(tgUserId)
    // Немає звернення — клієнт із розмови, що почалась до запуску атрибуції: нічого не створюємо
    if (!lead) return { ignored: true }
    if (lead.lead_at) return { already: true, lead_id: lead.id }
    db.prepare(`
      UPDATE tg_leads SET lead_at = ?, first_msg_type = ?, service = ?, phone = COALESCE(NULLIF(?, ''), phone)
      WHERE id = ? AND lead_at = ''
    `).run(at, clean(b.msg_type, 30), clean(b.service, 40), phone, lead.id)
    return { lead }
  })()
  if (!r.lead) return res.json(r)
  const lead = r.lead
  const fresh = db.prepare('SELECT * FROM tg_leads WHERE id = ?').get(lead.id)
  const click = fresh.click_id ? db.prepare('SELECT * FROM tg_clicks WHERE id = ?').get(fresh.click_id) : null
  const a = attribution(fresh, click)

  gaInBackground('telegram_lead', 'ga_lead_sent', fresh, click, at)
  syncCRM(fresh.id, fresh.phone ? 0 : CRM_WAIT_PHONE_MS)

  res.json({ first: true, lead_id: fresh.id, site: fresh.site, card: managerCard(fresh, a), summary: summaryText(fresh, a) })
})

// ── Бот: номер телефону ──────────────────────────────────────────────────────
router.post('/phone', requireBot, (req, res) => {
  const b = req.body || {}
  const tgUserId = clean(b.tg_user_id, 20)
  const phone = clean(b.phone, 30)
  if (!/^\d+$/.test(tgUserId) || !phone) return res.status(400).json({ error: 'bad request' })
  const r = db.transaction(() => {
    if (seen('phone', b.update_id)) return { duplicate: true }
    const lead = latestLead(tgUserId)
    if (!lead) return { ignored: true }
    db.prepare('UPDATE tg_leads SET phone = ? WHERE id = ?').run(phone, lead.id)
    return { lead }
  })()
  if (!r.lead) return res.json(r)
  if (r.lead.lead_at) syncCRM(r.lead.id, 0)
  res.json({ ok: true, lead_id: r.lead.id })
})

// ── Адмінка ──────────────────────────────────────────────────────────────────
router.get('/leads', requireAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT l.*, c.lang, c.placement, c.page_url, c.landing_url, c.referrer, c.utm, c.ad_ids,
           c.first_touch, c.last_touch, c.created_at AS click_at
    FROM tg_leads l LEFT JOIN tg_clicks c ON c.id = l.click_id
    ORDER BY l.id DESC LIMIT 2000
  `).all()
  res.json(rows.map(r => {
    const a = attribution(r, r.click_at ? { ...r, ga_client_id: '' } : null)
    return {
      id: r.id, site: r.site, created_at: r.start_at, lead_at: r.lead_at, status: r.attribution_status,
      tg_user_id: r.tg_user_id, tg_name: r.tg_name, tg_username: r.tg_username, phone: r.phone,
      msg_type: r.first_msg_type, service: r.service, lang: r.lang || '', placement: r.placement || '',
      page: a.page || '', source: a.source, campaign: a.campaign,
      utm: parseJSON(r.utm), ad_ids: parseJSON(r.ad_ids), referrer: r.referrer || '',
      crm_synced: !!r.crm_synced_at, crm_error: r.crm_error,
    }
  }))
})

router.get('/stats', requireAdmin, (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365)
  const since = new Date(Date.now() - days * 864e5).toISOString()
  const site = SITES[req.query.site] ? req.query.site : 'termojet'
  const one = (sql) => db.prepare(sql + ' AND site = ?').get(since, site).c
  res.json({
    days, site,
    clicks: one('SELECT COUNT(*) c FROM tg_clicks WHERE created_at >= ?'),
    starts: one('SELECT COUNT(*) c FROM tg_leads WHERE start_at >= ?'),
    starts_attributed: one("SELECT COUNT(*) c FROM tg_leads WHERE start_at >= ? AND attribution_status = 'confirmed'"),
    leads: one("SELECT COUNT(*) c FROM tg_leads WHERE lead_at >= ? AND lead_at != ''"),
  })
})

// ── Прибирання: старі натискання без звернення, журнал update_id ─────────────
function cleanup() {
  try {
    db.prepare("DELETE FROM tg_clicks WHERE used_by_tg_id = '' AND created_at < ?")
      .run(new Date(Date.now() - CLICK_RETENTION_DAYS * 864e5).toISOString())
    db.prepare('DELETE FROM tg_updates WHERE created_at < ?').run(new Date(Date.now() - 30 * 864e5).toISOString())
  } catch (e) { console.error('tg cleanup failed:', e.message) }
}
// Звернення, що не дійшли в CRM (перезапуск контейнера посеред повторів) — дозасилаємо
function resumeCRM() {
  try {
    const since = new Date(Date.now() - 7 * 864e5).toISOString()
    db.prepare("SELECT id, phone, lead_at FROM tg_leads WHERE lead_at != '' AND lead_at >= ? AND crm_synced_at = ''")
      .all(since).forEach(r => syncCRM(r.id, r.phone ? 0 : Math.max(0, Date.parse(r.lead_at) + CRM_WAIT_PHONE_MS - Date.now())))
  } catch (e) { console.error('tg CRM resume failed:', e.message) }
}
if (process.env.NODE_ENV !== 'test') {
  setTimeout(() => { cleanup(); resumeCRM() }, 30 * 1000).unref()
  setInterval(cleanup, 24 * 3600 * 1000).unref()
}

module.exports = router
module.exports._internal = { attribution, describeTouch, cleanTouch, cleanUrl, managerCard, summaryText }
