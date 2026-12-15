import { useState, useMemo, useEffect } from 'react'
import { useApp } from '../../context/AppContext'
import { formatDateTimeKyiv } from '../../utils/date'
import { Target, Download, Search, Send } from 'lucide-react'

// Парсимо utm (може бути об'єктом або JSON-рядком)
function getUtm(lead) {
  let u = lead.utm
  if (typeof u === 'string') { try { u = JSON.parse(u || '{}') } catch { u = {} } }
  return u && typeof u === 'object' ? u : {}
}

// created_at — UTC із SQLite; дата й час за Києвом
const fmtDate = s => (s ? formatDateTimeKyiv(s) || String(s) : '')

const TYPE_LABEL = { order: 'Замовлення', consultation: 'Консультація', dealer: 'Дилер', telegram: 'Telegram-чат', telegram_tj: 'Telegram-чат · TJ' }

// Статус атрибуції звернення в Telegram (backend/routes/tg.js)
const TG_STATUS = {
  confirmed: 'з посилання сайту',
  no_token: 'без посилання з сайту',
  unknown_token: 'невідоме посилання',
  expired: 'посилання прострочене',
  reused_token: 'чуже посилання',
}
const COLS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']

export default function AdminUTM() {
  const { orders = [], consultations = [], dealers = [], authHeaders } = useApp()
  const [q, setQ] = useState('')
  const [onlyUtm, setOnlyUtm] = useState(false)
  const [tgLeads, setTgLeads] = useState([])
  const [tgStats, setTgStats] = useState([])

  // Звернення в Telegram-чаті з атрибуцією (TELEGRAM-ATTRIBUTION-TZ.md)
  useEffect(() => {
    if (import.meta.env.VITE_BASE_URL !== '/') return
    const h = authHeaders ? authHeaders() : {}
    fetch('/api/tg/leads', { headers: h }).then(r => (r.ok ? r.json() : [])).then(setTgLeads).catch(() => {})
    Promise.all(['termojet', 'tjheatpump'].map(site =>
      fetch(`/api/tg/stats?days=30&site=${site}`, { headers: h }).then(r => (r.ok ? r.json() : null)).catch(() => null)
    )).then(list => setTgStats(list.filter(Boolean)))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => {
    const norm = (list, type) => list.map(l => {
      const u = getUtm(l)
      return {
        type,
        date: l.created_at || l.createdAt || '',
        name: l.name || '',
        phone: l.phone || '',
        email: l.email || '',
        utm_source: u.utm_source || '',
        utm_medium: u.utm_medium || '',
        utm_campaign: u.utm_campaign || '',
        utm_term: u.utm_term || '',
        utm_content: u.utm_content || '',
        hasUtm: COLS.some(k => u[k]),
      }
    })
    // Лідом у Telegram вважається перша змістовна дія; самі запуски бота без повідомлення не показуємо
    const tg = tgLeads.filter(l => l.lead_at).map(l => {
      const u = l.utm || {}
      return {
        type: l.site === 'tjheatpump' ? 'telegram_tj' : 'telegram',
        date: l.lead_at,
        name: l.tg_name || (l.tg_username ? '@' + l.tg_username : `TG ${l.tg_user_id}`),
        phone: l.phone || '',
        email: l.tg_username ? '@' + l.tg_username : '',
        utm_source: u.utm_source || '',
        utm_medium: u.utm_medium || '',
        utm_campaign: u.utm_campaign || '',
        utm_term: u.utm_term || '',
        utm_content: u.utm_content || '',
        hasUtm: COLS.some(k => u[k]),
        tgSource: l.source,
        tgPage: l.page,
        tgStatus: TG_STATUS[l.status] || l.status,
      }
    })
    let all = [
      ...norm(orders, 'order'),
      ...norm(consultations, 'consultation'),
      ...norm(dealers, 'dealer'),
      ...tg,
    ].sort((a, b) => new Date(b.date) - new Date(a.date))
    if (onlyUtm) all = all.filter(r => r.hasUtm)
    if (q.trim()) {
      const s = q.trim().toLowerCase()
      all = all.filter(r => [r.name, r.phone, r.email, r.utm_source, r.utm_medium, r.utm_campaign, r.utm_term, r.utm_content, r.tgSource, r.tgPage]
        .some(v => (v || '').toLowerCase().includes(s)))
    }
    return all
  }, [orders, consultations, dealers, tgLeads, q, onlyUtm])

  const withUtm = rows.filter(r => r.hasUtm).length

  function exportCsv() {
    const head = ['Дата', 'Тип', "Ім'я", 'Телефон', 'Email', ...COLS, 'Джерело (Telegram)', 'Сторінка кнопки']
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`
    const lines = [head.map(esc).join(',')]
    rows.forEach(r => lines.push([fmtDate(r.date), TYPE_LABEL[r.type], r.name, r.phone, r.email,
      r.utm_source, r.utm_medium, r.utm_campaign, r.utm_term, r.utm_content, r.tgSource || '', r.tgPage || ''].map(esc).join(',')))
    const blob = new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `utm-leads-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  return (
    <div className="p-4 md:p-6">
      <div className="flex items-center gap-3 mb-1">
        <Target size={22} className="text-[var(--accent)]" />
        <h1 className="text-xl font-bold">UTM — джерела лідів</h1>
      </div>
      <p className="text-sm text-gray-500 mb-5">Звідки прийшов клієнт: джерело, канал, кампанія — для аналітики та ремаркетингу.</p>

      {/* Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-5">
        <div className="bg-white border border-gray-100 rounded-xl p-4"><div className="text-2xl font-bold">{rows.length}</div><div className="text-xs text-gray-500">Усього лідів</div></div>
        <div className="bg-white border border-gray-100 rounded-xl p-4"><div className="text-2xl font-bold">{withUtm}</div><div className="text-xs text-gray-500">З UTM-мітками</div></div>
        <div className="bg-white border border-gray-100 rounded-xl p-4"><div className="text-2xl font-bold">{rows.length ? Math.round(withUtm / rows.length * 100) : 0}%</div><div className="text-xs text-gray-500">Покриття UTM</div></div>
      </div>

      {tgStats.map(tgStats => (
        <div key={tgStats.site} className="mb-5 bg-white border border-gray-100 rounded-xl p-4">
          <div className="flex items-center gap-2 text-sm font-semibold mb-3"><Send size={15} className="text-[#229ED9]" /> Telegram-чат {tgStats.site === 'tjheatpump' ? '· tjheatpump.com.ua' : '· termojet.com.ua'} · воронка за {tgStats.days} днів</div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
            {[
              [tgStats.clicks, 'Натискань кнопки'],
              [tgStats.starts, 'Запусків бота'],
              [tgStats.starts_attributed, 'з них із джерелом'],
              [tgStats.leads, 'Звернень (написали)'],
            ].map(([n, label]) => (
              <div key={label}><div className="text-xl font-bold">{n}</div><div className="text-xs text-gray-500">{label}</div></div>
            ))}
          </div>
        </div>
      ))}

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <div className="relative flex-1 min-w-[220px]">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Пошук: ім'я, телефон, кампанія…"
            className="w-full pl-9 pr-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-[var(--accent)]" />
        </div>
        <label className="flex items-center gap-2 text-sm text-gray-600 select-none">
          <input type="checkbox" checked={onlyUtm} onChange={e => setOnlyUtm(e.target.checked)} /> Тільки з UTM
        </label>
        <button onClick={exportCsv} className="inline-flex items-center gap-2 px-3 py-2 bg-[var(--accent)] text-white text-sm font-semibold rounded-lg hover:opacity-90">
          <Download size={15} /> CSV
        </button>
      </div>

      {/* Table */}
      <div className="overflow-x-auto border border-gray-100 rounded-xl bg-white">
        <table className="w-full text-sm whitespace-nowrap">
          <thead>
            <tr className="text-left text-xs uppercase text-gray-400 border-b border-gray-100">
              <th className="px-3 py-2.5">Дата</th>
              <th className="px-3 py-2.5">Тип</th>
              <th className="px-3 py-2.5">Контакт</th>
              <th className="px-3 py-2.5">Source</th>
              <th className="px-3 py-2.5">Medium</th>
              <th className="px-3 py-2.5">Campaign</th>
              <th className="px-3 py-2.5">Term</th>
              <th className="px-3 py-2.5">Content</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr><td colSpan={8} className="px-3 py-10 text-center text-gray-400">Лідів не знайдено</td></tr>
            ) : rows.map((r, i) => (
              <tr key={i} className="border-b border-gray-50 hover:bg-gray-50">
                <td className="px-3 py-2.5 text-gray-500">{fmtDate(r.date)}</td>
                <td className="px-3 py-2.5">{TYPE_LABEL[r.type]}</td>
                <td className="px-3 py-2.5">
                  <div className="font-medium text-gray-900">{r.name || '—'}</div>
                  <div className="text-xs text-gray-400">{[r.phone, r.email].filter(Boolean).join(' · ')}</div>
                  {r.type.startsWith('telegram') && (
                    <div className="text-xs text-gray-500 mt-0.5">📊 {r.tgSource}{r.tgPage ? ` · ${r.tgPage}` : ''} <span className="text-gray-300">({r.tgStatus})</span></div>
                  )}
                </td>
                <td className="px-3 py-2.5">{r.utm_source || <span className="text-gray-300">—</span>}</td>
                <td className="px-3 py-2.5">{r.utm_medium || <span className="text-gray-300">—</span>}</td>
                <td className="px-3 py-2.5">{r.utm_campaign || <span className="text-gray-300">—</span>}</td>
                <td className="px-3 py-2.5">{r.utm_term || <span className="text-gray-300">—</span>}</td>
                <td className="px-3 py-2.5">{r.utm_content || <span className="text-gray-300">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
