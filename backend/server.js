const express = require('express')
const cors = require('cors')
const rateLimit = require('express-rate-limit')
const path = require('path')
const fs = require('fs')
const compression = require('compression')

const app = express()
const PORT = process.env.PORT || 3000

// ── Мови сайту ────────────────────────────────────────────────────────────────
// HIDDEN_LANGS — мови, ЗАХОВАНІ з публічного боку (рішення власниці 17.09.2026:
// польська). Переклади нікуди не діваються: i18n товарів у БД і T.pl у фронті
// лишаються недоторканими. Заховано саме показ: немає в перемикачі мов, у
// hreflang, у sitemap і в merchant-фідах, а /pl/... віддає 301 на українську.
//
// ПОВЕРНУТИ МОВУ = прибрати її код звідси та з HIDDEN_LANGS у
// src/i18n/translations.js, тоді перегенерувати sitemap:
//   node scripts/gen-sitemap.cjs   (тільки на актуальній прод-БД!)
const HIDDEN_LANGS = ['pl']
const ALL_LANGS = ['uk', 'en', 'pl', 'fr', 'de', 'ro']
const LANGS = ALL_LANGS.filter(lg => !HIDDEN_LANGS.includes(lg))
// Мови з префіксом у URL (усі, крім української) — джерело для SSR-роутів і catch-all.
const INTL_LANGS = LANGS.filter(lg => lg !== 'uk')

// За nginx reverse-proxy у Docker: nginx (127.0.0.1) → published-порт контейнера,
// тож усередині контейнера peer = docker-gateway (172.x.x.x), НЕ loopback. Тому
// довіряємо loopback + приватним діапазонам (unique-local) — Express пройде ланцюг
// довірених приватних проксі й візьме реальний клієнтський IP з X-Forwarded-For
// (nginx ставить XFF=$proxy_add_x_forwarded_for). Зовнішній клієнт (публічний peer)
// не довірений → його XFF ігнорується, req.ip = справжній IP. Потрібно для коректного
// rate-limiting і IP-allowlist вебхука Binotel.
app.set('trust proxy', ['loopback', 'uniquelocal'])

// gzip-стиснення всіх відповідей (−~75% ваги JS/HTML/JSON)
app.use(compression())

// security-заголовки. CSP навмисно поблажлива (allow https:) — блокує http/mixed-content,
// inline-object/embed та base-uri, але не ламає шрифти Google, GTM, мапи, курс НБУ й 3D-в'юер.
// FIX 6 — removed 'unsafe-eval' from script-src; added frame-ancestors 'self'
// 'wasm-unsafe-eval' — дозволяє WebAssembly для 3D-в'юера (model-viewer), але НЕ
// загальний eval (значно безпечніше за 'unsafe-eval').
const CSP = [
  "default-src 'self' https: data: blob:",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: blob: https:",
  "font-src 'self' https: data:",
  "connect-src 'self' https:",
  "frame-src 'self' https:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ')
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('Content-Security-Policy', CSP)
  next()
})

// FIX 5 — CORS allowlist from env CORS_ORIGINS (comma-separated) with sensible defaults
const corsAllowed = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
  : [
      'https://termojet.com.ua',
      'https://www.termojet.com.ua',
      'https://app.termojet.com.ua',
      'http://49.13.154.30:8080',
      'http://localhost:5173',
    ]
// Кнопка Telegram на tjheatpump.com.ua створює токен атрибуції тут (спільний бот і база,
// routes/tg.js) — для цього сайту відкрито лише POST /api/tg/click, решта API як і раніше.
const TG_CLICK_ORIGINS = ['https://tjheatpump.com.ua', 'https://www.tjheatpump.com.ua']
app.use(cors((req, cb) => {
  const o = req.header('Origin')
  const ok = !o || corsAllowed.includes(o) || (req.path === '/api/tg/click' && TG_CLICK_ORIGINS.includes(o))
  cb(null, { origin: ok, credentials: true })
}))
app.use(express.json({ limit: '10mb' }))
app.use(express.urlencoded({ extended: true }))

// 301-редіректи зі старих WP-URL (termojet.com.ua) на нові React-маршрути — для збереження
// SEO-трафіку при переносі домену. Карта: backend/redirects.json (генерує scripts/gen-redirects.mjs).
// Мовні префікси /pl /en /de /fr стрипаємо й шукаємо UA-відповідник.
// ВАЖЛИВО: стрипуємо лише якщо стрипнутий шлях реально є в redirects.json, щоб не 301-ити
// чинні /en/catalog/... і /en/blog/... маршрути.
let REDIRECTS = {}
try { REDIRECTS = JSON.parse(fs.readFileSync(path.join(__dirname, 'redirects.json'), 'utf8')) } catch {}
// Аліаси РЕАКТ-роутів (не старі WP-URL, тому їх нема в redirects.json — генератор
// бере джерело з wp-urls.txt). У App.jsx вони оголошені через <Navigate>, тобто
// редірект стається ЛИШЕ після виконання JS: сервер віддавав HTTP 200 із дефолтним
// title і canonical на головну → для Google це дублікати головної. Дзеркалимо їх
// серверним 301, як уже зроблено для /dealers і /support.
Object.assign(REDIRECTS, {
  '/training': '/navchannya',   // App.jsx: <Navigate to="/navchannya">
  '/warranty': '/service',      // App.jsx: <Navigate to="/service">
})
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next()
  let p = req.path.replace(/\/+$/, '') || '/'
  // Шлях може приходити URL-закодованим (напр. кирилиця %D0%B0…) — розкодовуємо,
  // щоб збігалося з ключами карти редиректів.
  try { p = decodeURIComponent(p) } catch {}
  // ro додано 02.09: під час розкату румунської цей регекс пропустили, тому
  // /ro/dealers, /ro/warranty тощо не 301-ились, а падали в catch-all і віддавали
  // HTTP 200 з дефолтним title і canonical на головну (дублікати для Google).
  const lng = p.match(/^\/(pl|en|de|fr|ro)(\/.*|)$/)
  if (lng) {
    const stripped = lng[2] || '/'
    // Редіректимо тільки якщо стрипнутий шлях є в redirects.json.
    // Якщо стрипнутого шляху нема — це чинний /en/... маршрут, пропускаємо далі.
    if (REDIRECTS[stripped] && REDIRECTS[stripped] !== req.path) {
      return res.redirect(301, REDIRECTS[stripped])
    }
    return next()
  }
  const to = REDIRECTS[p]
  if (to && to !== req.path) return res.redirect(301, to)
  next()
})

// Прекомпресовані 3D-моделі: якщо поряд лежить <file>.gz — віддаємо його з
// Content-Encoding: gzip (нуль CPU на запит, браузер розпакує прозоро в оригінал).
// Важкі STEP зберігаємо на сервері ЛИШЕ як .gz (економить диск і деплой ~4×).
const UPLOADS_DIR = path.join(__dirname, 'uploads')
app.get(/^\/uploads\/.+\.(glb|step)$/i, (req, res, next) => {
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next()
  const rel = decodeURIComponent(req.path.replace(/^\/uploads\//, ''))
  const gzPath = path.join(UPLOADS_DIR, rel + '.gz')
  if (!gzPath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(gzPath)) return next()
  res.setHeader('Content-Type', req.path.toLowerCase().endsWith('.glb') ? 'model/gltf-binary' : 'application/step')
  res.setHeader('Content-Encoding', 'gzip')
  res.setHeader('Vary', 'Accept-Encoding')
  res.setHeader('Cache-Control', 'public, max-age=604800')
  res.sendFile(gzPath)
})

// Фото товарів у WebP — той самий прийом, що з .gz вище, але для картинок:
// якщо поряд із <file>.png лежить <file>.png.webp і браузер приймає webp —
// віддаємо його. URL не змінюється, тому НЕ треба чіпати посилання в БД
// (`products.image` / `images`), де їх 404 штуки.
// Навіщо: фото товарів у public/images лежали в PNG — 113 файлів понад 100 кБ
// на 41.8 МБ; на сторінці товару найважчі були 380/254/228 кБ і стояли в черзі
// перед LCP. WebP q=82 → 9.0 МБ (−78%). Оригінали лишаються: старі браузери й
// будь-що, що посилається на них напряму, працюють як раніше.
// (Легасі `/wp-content/uploads` уже віддає webp через nginx — див. DEPLOY.md.)
// (шлях рахуємо в обробнику: const DIST оголошено нижче за цей рядок)
// `/assets/` виключено: там збірка Vite з власними хешованими іменами.
app.get(/^\/(?!assets\/).+\.(png|jpe?g)$/i, (req, res, next) => {
  if (!/\bimage\/webp\b/.test(req.headers.accept || '')) return next()
  let rel
  try { rel = decodeURIComponent(req.path.replace(/^\//, '')) } catch { return next() }
  const webpPath = path.join(DIST, rel + '.webp')
  if (!webpPath.startsWith(DIST + path.sep) || !fs.existsSync(webpPath)) return next()
  res.setHeader('Content-Type', 'image/webp')
  res.setHeader('Vary', 'Accept')
  res.setHeader('Cache-Control', 'public, max-age=604800')
  res.sendFile(webpPath)
})

// static uploads (3D-моделі, документи) — кеш на 7 днів
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), { maxAge: '7d' }))

// Зменшені копії фото товарів (/img/<ширина>/<шлях>) — див. routes/img.js
app.use('/img', require('./routes/img'))

// FIX 4 — rate limiters (req.ip = real client IP via trust proxy 'loopback' set above)

// Login: max 10 attempts per 15 min
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
})

// Public write endpoints: max 20 POSTs per minute
const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method !== 'POST',
})

// Nova Poshta proxy: max 60 requests per minute
const npLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
})

// Binotel call webhook: до 120 запитів/хв (на дзвінок кілька подій + захист від флуду).
// НЕ через writeLimiter (20/хв) — сплеск дзвінків не має губити події.
const binotelLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
})

// API routes
const { router: authRouter } = require('./routes/auth')
app.post('/api/auth/login', loginLimiter)
app.use('/api/auth', authRouter)
app.use('/api/products', require('./routes/products'))
app.use('/api/orders', writeLimiter, require('./routes/orders'))
app.use('/api/consultations', writeLimiter, require('./routes/consultations'))
app.use('/api/dealers', writeLimiter, require('./routes/dealers'))
app.use('/api/blog', require('./routes/blog'))
app.use('/api/portfolio', require('./routes/portfolio'))
app.use('/api/reviews', writeLimiter, require('./routes/reviews'))
app.use('/api/product-reviews', writeLimiter, require('./routes/product-reviews'))
app.use('/api/files', require('./routes/files'))
app.use('/api/settings', require('./routes/settings'))
app.use('/api/subscribers', writeLimiter, require('./routes/subscribers'))
app.use('/api/faq', require('./routes/faq'))
app.use('/api/banners', require('./routes/banners'))
app.use('/api/promos', require('./routes/promos'))
app.use('/api/clients', require('./routes/clients'))
app.use('/api/analytics', require('./routes/analytics'))
app.use('/api/np', npLimiter, require('./routes/novaposhta'))
app.use('/api/upload', require('./routes/upload'))
// Binotel API PUSH: вхідний дзвінок → лід у CRM + Telegram (backend/routes/binotel.js)
app.use('/api/webhooks/binotel', binotelLimiter, require('./routes/binotel'))
// Атрибуція звернень у Telegram: /click — публічний (сайт), /start|lead|phone — бот за X-TG-Secret
// Окремий ліміт: кліки Telegram не мають з'їдати бюджет замовлень (спільний IP мобільних мереж)
app.use('/api/tg/click', rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false }))
app.use('/api/tg', require('./routes/tg'))

// Заховані мови: /pl/catalog/... → 301 на ту саму сторінку українською.
// Стоїть ДО мовних SSR-роутів і catch-all, інакше /pl встиг би віддати 404.
// Зникне само собою, щойно мову приберуть із HIDDEN_LANGS.
if (HIDDEN_LANGS.length) {
  app.get(new RegExp(`^/(${HIDDEN_LANGS.join('|')})(/.*)?$`), (req, res) => {
    const rest = req.params[1] || ''
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : ''
    res.redirect(301, (rest || '/') + qs)
  })
}

// Google Shopping / Merchant Center фіди (динамічні, з БД) — ДО SPA-статики
const { feed: merchantFeed } = require('./routes/merchant')
// Фіди — лише для публічних мов: заховані (HIDDEN_LANGS) віддають 404, а щойно
// мову повернуть — її фід оживає сам, без правок тут.
// uk → /google-merchant.xml, решта → /google-merchant-<lang>.xml.
for (const lg of LANGS) {
  app.get(lg === 'uk' ? '/google-merchant.xml' : `/google-merchant-${lg}.xml`, merchantFeed(lg))
}

// Завантаження прайсу. Саме посилання для розсилки — це /prays (сторінка з og-картинкою,
// бо месенджери будують прев'ю з HTML, а .xlsx ніякого HTML не має). Звідси кнопка веде
// на /prays/faylom; /price лишається коротким прямим лінком для тих, кому треба одразу файл.
//
// Віддає НАЙСВІЖІШИЙ файл price-termojet-*.xlsx з uploads/files, тож оновити прайс —
// це просто покласти туди новий файл, без правок коду й без перезбірки.
//
// Кеш вимкнено явно: express.static віддає /uploads з maxAge 7d, і під сталою адресою
// той, хто вже качав, тиждень отримував би стару ціну.
app.get(['/prays/faylom', '/price'], (req, res) => {
  const dir = path.join(__dirname, 'uploads', 'files')
  let newest = null
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/^price-termojet-.*\.xlsx$/i.test(f)) continue
      const st = fs.statSync(path.join(dir, f))
      if (!newest || st.mtimeMs > newest.mtime) newest = { file: f, mtime: st.mtimeMs }
    }
  } catch { /* теки може не бути — віддамо 404 нижче */ }
  if (!newest) return res.status(404).send('Прайс тимчасово недоступний')
  res.setHeader('Cache-Control', 'no-cache, must-revalidate')
  // Ім'я, під яким файл ляже партнеру на диск. Дату беремо з назви файлу на диску
  // (price-termojet-РРРР-ММ-ДД-ua.xlsx) і показуємо так само, як написано на титульній
  // сторінці самого прайсу — «ДІЙСНИЙ З 08.09.2026». Якщо дня в назві немає, лишається
  // місяць і рік.
  const d = newest.file.match(/(\d{4})-(\d{2})(?:-(\d{2}))?/)
  const edition = d ? (d[3] ? `${d[3]}.${d[2]}.${d[1]}` : `${d[2]}.${d[1]}`) : ''
  res.download(path.join(dir, newest.file), `TERMOJET Прайс-лист${edition ? ' ' + edition : ''}.xlsx`)
})

// serve React build
const DIST = path.join(__dirname, '..', 'dist')
app.use(express.static(DIST, {
  // НЕ робити 301 на директорію (напр. /files → /files/) — такі шляхи мають віддаватись
  // SPA-маршрутом React (FilesPage), а не редиректом. Реальні файли віддаються як є.
  redirect: false,
  // index: false — не автосервити index.html для /, щоб catch-all міг вставити hreflang
  index: false,
  setHeaders: (res, filePath) => {
    // хешовані ассети (vite кладе контент-хеш у назву) — кеш на рік, immutable
    if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    } else if (/\.(png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|glb|gltf)$/i.test(filePath)) {
      // Статичні медіа з public/ (фото товарів, шрифти, 3D-моделі) — кеш на 7 днів.
      // Раніше йшли з no-cache → браузер ревалідував КОЖНЕ фото при кожній навігації/
      // перемальовуванні (білий кадр → блимання, зайвий трафік на важких PNG).
      res.setHeader('Cache-Control', 'public, max-age=604800')
    } else {
      // index.html та інші кореневі файли — завжди свіжі
      res.setHeader('Cache-Control', 'no-cache')
    }
  },
}))

// ── Хелпери SEO-ін'єкту ──────────────────────────────────────────────────────
const _db = require('./db')
const SITE = 'https://termojet.com.ua'
const DEFAULT_OG_IMG = `${SITE}/images/portfolio/proj-1.jpg`
const DEFAULT_TITLE = 'Termojet — Виробник обладнання для котелень'
const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const absImg = u => {
  if (!u) return DEFAULT_OG_IMG
  if (/^https?:\/\//i.test(u)) return u
  return SITE + (u.startsWith('/') ? u : '/' + u)
}
const stripHtml = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

// Мультимовність: uk (без префікса) + en/pl/fr/de (з префіксом URL).
// LANG_PREFIX → префікс шляху; langBase → базовий URL для мови.
// Локалізований контент товарів живе в i18n (усі 331 товари мають en/pl/fr/de);
// категорії/статика/блог мають uk+en тексти, для pl/fr/de fallback на en-мітки.
const LANG_PREFIX = { uk: '', en: '/en', pl: '/pl', fr: '/fr', de: '/de', ro: '/ro' }
const langBase = lang => SITE + (LANG_PREFIX[lang] || '')

// Локалізований вибір із фолбеком ro → en → uk (pl/fr/de не мають власного тексту → en).
function pickL(lang, uk, en, ro) {
  if (lang === 'ro') return ro || en || uk
  return lang !== 'uk' ? (en || uk) : uk
}
// Те саме для обʼєктів виду { uk:[...], en:[...], ro:[...] }.
function pickArr(obj, lang) {
  if (lang === 'ro' && obj.ro) return obj.ro
  return lang !== 'uk' ? obj.en : obj.uk
}

// Хелпер локалізації: повертає локалізовані поля для lang з фолбеком на UA-колонки.
// Для товарів: {name, description, short_desc, seo_title, meta_description}.
// Для блогу: {title, excerpt, content}.
function pickLang(row, lang) {
  if (!lang || lang === 'uk') return row
  let i18n = null
  try { i18n = row.i18n ? JSON.parse(row.i18n) : null } catch {}
  if (!i18n || !i18n[lang]) return row
  const loc = i18n[lang]
  return Object.assign({}, row, {
    name: loc.name || row.name,
    title: loc.title || row.title,
    description: loc.description || row.description,
    short_desc: loc.short_desc || row.short_desc,
    // seo_title/meta_description БЕЗ укр-фолбеку: у i18n товарів їх немає, і фолбек
    // на row.* давав УКРАЇНСЬКИЙ <title> на pl/en/fr/de-сторінках. null → хендлер
    // падає на локалізований name/short_desc (title/desc тією ж мовою, що й контент).
    seo_title: loc.seo_title || null,
    meta_description: loc.meta_description || null,
    excerpt: loc.excerpt || row.excerpt,
    content: loc.content || row.content,
  })
}

// A+ per-товар і per-стаття: серверний ін'єкт у сирий HTML (для краулерів, у т.ч. LLM-ботів без JS).
// Метадані беремо з готових полів БД: seo_title (≤60, унікальні), meta_description.
// Head: title/canonical(self)/description/og. Body: у <noscript> ставимо сторінковий H1 +
// опис (React на клієнті рендерить своє в #root; <noscript> користувачам не видно → без флешу).

// Спільний хелпер ін'єкту метаданих у shell (для краулерів/LLM без JS).
// alternates: [{hreflang, href}] — список <link rel="alternate"> для hreflang.
// Вставляємо їх одразу після canonical-тега.
// Organization schema (дзеркало src/components/SEO.jsx ORGANIZATION_SCHEMA) — на всіх сторінках.
const ORG_SCHEMA = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: 'Termojet',
  url: SITE,
  logo: `${SITE}/logo-orange.png`,
  description: 'Виробник насосних груп, колекторів, клапанів та систем для котелень. Власне виробництво в Україні з 2002 року.',
  foundingDate: '2002',
  address: { '@type': 'PostalAddress', addressCountry: 'UA', addressLocality: 'Київ' },
  contactPoint: {
    '@type': 'ContactPoint', telephone: '+380-50-718-91-65',
    contactType: 'customer service', availableLanguage: ['Ukrainian', 'English', 'Polish'],
  },
  sameAs: ['https://www.facebook.com/Termojet.ukr/', 'https://www.instagram.com/termojetua/', 'https://www.youtube.com/@termojetofficial'],
}

// Будує BreadcrumbList із пар {name, url}.
// Крихти категорії: [батьківська, якщо є] + сама категорія (CATEGORY_META[..].parent)
function categoryCrumbs(cat, lang) {
  const base = langBase(lang)
  const out = []
  const cm = CATEGORY_META[cat]
  const pm = cm?.parent && CATEGORY_META[cm.parent]
  if (pm) out.push({ name: pickL(lang, pm.name, pm.nameEn, pm.nameRo), url: `${base}/catalog/${encodeURIComponent(cm.parent)}` })
  if (cm) out.push({ name: pickL(lang, cm.name, cm.nameEn, cm.nameRo), url: `${base}/catalog/${encodeURIComponent(cat)}` })
  return out
}

// ── SEO-шаблони категорій (src/data/category-landing.json; той самий файл читає фронт) ──
// Для JSON-LD: CollectionPage + ItemList (товари категорії) і FAQPage. Ціни у відповідях
// FAQ — токени {min:<група>}/{max:<група>}, рахуємо так само, як utils/categoryLanding.js.
let CATEGORY_LANDING = {}
try { CATEGORY_LANDING = require(path.join(__dirname, '..', 'src', 'data', 'category-landing.json')) } catch { /* без шаблонів */ }
// Дзеркало PRICE_FMT із src/utils/currency.js (сума в ₴ → рядок за мовою); має збігатися з фронтом
const groupD = (n, sep) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, sep)
const UAH_FMT = {
  uk: n => `${groupD(n, '\u00a0')}\u00a0грн`,
  en: n => `UAH\u00a0${groupD(n, ',')}`,
  pl: n => `${n >= 10000 ? groupD(n, '\u00a0') : groupD(n, '')}\u00a0UAH`,
  fr: n => `${groupD(n, '\u202f')}\u00a0UAH`,
  de: n => `${groupD(n, '.')}\u00a0UAH`,
  ro: n => `${groupD(n, '.')}\u00a0UAH`,
}
const fmtUahLang = (n, lang) => (UAH_FMT[lang] || UAH_FMT.uk)(n)
const landingCfg = (cat, lang) => CATEGORY_LANDING[cat]?.[lang] || null
// Відео товарів: правила ті самі, що в галереї (src/data/productVideos.js → product-videos.json)
let PRODUCT_VIDEOS = []
let VIDEO_META = new Map() // id → {title, date, duration}: відео товарів + other (блог, «Про нас»)
try {
  const pv = require(path.join(__dirname, '..', 'src', 'data', 'product-videos.json'))
  PRODUCT_VIDEOS = pv.videos
  VIDEO_META = new Map([...pv.videos, ...(pv.other || [])].map(v => [v.id, v]))
} catch { /* без відео */ }
const videoObject = (v, name = v.title) => ({
  '@context': 'https://schema.org',
  '@type': 'VideoObject',
  name,
  description: v.title,
  thumbnailUrl: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
  uploadDate: v.date,
  duration: `PT${v.duration}S`,
  embedUrl: `https://www.youtube.com/embed/${v.id}`,
  contentUrl: `https://www.youtube.com/watch?v=${v.id}`,
})
function productVideoJsonLd(row, cat) {
  const hay = `${row.name} ${row.sku || ''}`
  return PRODUCT_VIDEOS.filter(v =>
    (!v.cats || v.cats.includes(cat)) &&
    (!v.match || new RegExp(v.match, 'i').test(hay)) &&
    (!v.not || !new RegExp(v.not, 'i').test(hay))
  ).map(v => videoObject(v))
}
// Відео в тексті статті — рядок «@[назва](https://youtu.be/ID)» (розмітка BlogPostPage)
const BLOG_VIDEO_RE = /^@\[([^\]]*)\]\((?:https?:\/\/)?(?:www\.)?(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([\w-]{11})[^\s)]*\)\s*$/gm
function blogVideoJsonLd(content) {
  return [...String(content || '').matchAll(BLOG_VIDEO_RE)]
    .filter(m => VIDEO_META.has(m[2]))
    .map(m => videoObject(VIDEO_META.get(m[2]), m[1] || VIDEO_META.get(m[2]).title))
}
// Товари категорії для ItemList / цін FAQ (лише якщо в категорії є SEO-шаблон)
function landingProductsFor(cat) {
  if (!CATEGORY_LANDING[cat]) return []
  return _db.prepare('SELECT name, slug, price, sale_price, currency, i18n FROM products WHERE category_slug = ? AND is_visible = 1 ORDER BY name').all(cat)
}
// Ціни шаблону для токенів {min} / {max} / {min:<група>}: з євро за курсом, валюта — за мовою.
// Повертає fill(s) — підставляє відомі токени, невідомі лишає як є.
function landingFill(cat, lang, products, eurRate) {
  const cfg = CATEGORY_LANDING[cat]?.[lang]
  const uah = p => {
    const sale = Number(p.sale_price) > 0 && (!Number(p.price) || Number(p.sale_price) < Number(p.price)) ? Number(p.sale_price) : Number(p.price)
    if (!sale) return 0
    return p.currency === 'EUR' ? (eurRate ? Math.round(sale * eurRate) : 0) : sale
  }
  const ctx = {}
  const range = list => { const v = list.map(uah).filter(x => x > 0); return v.length ? [Math.min(...v), Math.max(...v)] : null }
  // match / minExclude — підрядок назви або масив підрядків (як nameHit у src/utils/categoryLanding.js)
  const hit = (name, match) => [].concat(match || '').some(m => String(name || '').toLowerCase().includes(String(m).toLowerCase()))
  const priced = (cfg.minExclude || []).length ? products.filter(p => !hit(p.name, cfg.minExclude)) : products
  const all = range(priced); if (all) { ctx.min = all[0]; ctx.max = all[1] }
  for (const g of cfg.groups || []) {
    const r = range(priced.filter(p => hit(p.name, g.match)))
    if (r) { ctx[`min:${g.key}`] = r[0]; ctx[`max:${g.key}`] = r[1] }
  }
  return s => String(s || '').replace(/\{([\w:]+)\}/g, (m, k) => (ctx[k] != null ? fmtUahLang(ctx[k], lang) : m))
}
// title шаблону: seo.title з токеном ціни («Купити … від {min} | Termojet»); немає ціни (курс ще
// не прийшов) — seo.titleFallback, щоб у видачу не потрапив сирий токен
function landingTitle(cat, lang, cfg) {
  if (!cfg?.seo?.title) return null
  const t = landingFill(cat, lang, landingProductsFor(cat), peekEurRate())(cfg.seo.title)
  return /\{[\w:]+\}/.test(t) ? (cfg.seo.titleFallback || t.replace(/\{[\w:]+\}/g, '').replace(/\s+\|/, ' |')) : t
}
// description шаблону: токен ціни, як у title; немає курсу — seo.descriptionFallback
function landingDescription(cat, lang, cfg) {
  if (!cfg?.seo?.description) return null
  const d = landingFill(cat, lang, landingProductsFor(cat), peekEurRate())(cfg.seo.description)
  return /\{[\w:]+\}/.test(d) ? (cfg.seo.descriptionFallback || d.replace(/\{[\w:]+\}/g, '')) : d
}
function landingJsonLd(cat, lang, { url, name, products, eurRate }) {
  const cfg = CATEGORY_LANDING[cat]?.[lang]
  if (!cfg) return []
  const base = langBase(lang)
  const fill = landingFill(cat, lang, products, eurRate)
  const out = [{
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: cfg.h1 || name,
    url,
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: products.length,
      itemListElement: products.map((p, i) => ({ '@type': 'ListItem', position: i + 1, name: pickLang(p, lang).name || p.name, url: `${base}/catalog/${encodeURIComponent(cat)}/${encodeURIComponent(p.slug)}` })),
    },
  }]
  // Якщо в FAQ лишився токен (немає курсу/цін) — питання не віддаємо, щоб не показати «{min:int}»
  const faq = (cfg.faq?.items || []).map(f => ({ q: f.q, a: fill(f.a) })).filter(f => !/\{[\w:]+\}/.test(f.a))
  if (faq.length) out.push({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    // [текст](/адреса) — посилання в тексті сторінки; у розмітці лишаємо сам текст
    mainEntity: faq.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') } })),
  })
  return out
}

function buildBreadcrumb(items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({
      '@type': 'ListItem', position: i + 1, name: it.name, item: it.url,
    })),
  }
}

// Серіалізує масив JSON-LD у <script>-теги. Екрануємо '<' → '<' (щоб жодне поле
// не могло закрити <script> чи створити тег) — правильний escape для JSON усередині HTML.
function jsonLdScripts(schemas) {
  return (schemas || [])
    .filter(Boolean)
    .map(s => `<script type="application/ld+json">${JSON.stringify(s).replace(/</g, '\\u003c')}</script>`)
    .join('\n    ')
}

// Абсолютні URL зображень товару з JSON-поля images (з фолбеком на головне фото).
function productImages(imagesJson, fallback) {
  try {
    const arr = JSON.parse(imagesJson)
    if (Array.isArray(arr) && arr.length) return arr.map(u => absImg(u))
  } catch { /* нижче — фолбек */ }
  return fallback ? [fallback] : []
}

// Курс EUR→грн для серверної SEO-розмітки (НБУ × 1.022, кеш 1 год) — дзеркало
// src/utils/currency.js. Потрібен, щоб Product-схема EUR-товарів віддавала ціну в
// грн (як показує сайт), а не сире число EUR з підписом «грн» (Google бачив би
// ціну у ~52× нижчу за реальну).
const EUR_MARKUP = 1.022
let _eurCache = { rate: null, ts: 0 }
let _eurFailTs = 0
let _eurInflight = null
// Таймаут 1.5 с і пауза 5 хв після невдачі: НБУ буває недоступний з закордонного
// IP сервера, а без цього кожен запит сторінки чекав би на зависле з'єднання.
async function getEurRate() {
  const now = Date.now()
  if (_eurCache.rate && now - _eurCache.ts < 3600 * 1000) return _eurCache.rate
  if (now - _eurFailTs < 5 * 60 * 1000) return _eurCache.rate || 51 * EUR_MARKUP
  _eurInflight ||= (async () => {
    try {
      const res = await fetch('https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=EUR&json',
        { signal: AbortSignal.timeout(1500) })
      const data = await res.json()
      const rate = data[0]?.rate
      if (rate) { _eurCache = { rate: rate * EUR_MARKUP, ts: Date.now() }; return }
    } catch { /* нижче — фолбек */ }
    _eurFailTs = Date.now()
  })().finally(() => { _eurInflight = null })
  await _eurInflight
  return _eurCache.rate || 51 * EUR_MARKUP
}
// Для SSR: відомий курс без очікування мережі (навіть застарілий — оновиться у фоні).
// null лише до першого успішного запиту після старту — тоді ціни EUR-товарів
// сервер покаже в €, як і браузер до приходу курсу.
function peekEurRate() {
  if (!_eurCache.rate || Date.now() - _eurCache.ts >= 3600 * 1000) getEurRate().catch(() => {})
  return _eurCache.rate
}
peekEurRate() // прогрів при старті

// Product + BreadcrumbList + Organization для сторінки товару (дзеркало SEO.jsx, серверно з БД).
function buildProductJsonLd(row, loc, { url, img, desc, cat, lang, eurRate }) {
  const en = lang !== 'uk' // мітки/назви категорій: uk або міжнародні (en як fallback для pl/fr/de)
  const base = langBase(lang)
  const cm = CATEGORY_META[cat]
  const product = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: loc.name,
    description: desc,
    sku: row.sku || undefined,
    mpn: row.sku || undefined,
    image: productImages(row.images, img),
    brand: { '@type': 'Brand', name: 'Termojet' },
    category: cm ? pickL(lang, cm.name, cm.nameEn, cm.nameRo) : undefined,
  }
  const hasPrice = effPrice(row) > 0
  if (hasPrice) {
    // Ціна завжди в грн: UAH-товари як є; EUR-товари конвертуємо (НБУ×1.022),
    // так само як показує сайт (src/utils/currency.js toUAH) — інакше схема
    // віддавала б сире число EUR із підписом «грн».
    const priceUah = row.currency === 'EUR' && eurRate
      ? String(Math.round(effPrice(row) * eurRate))
      : String(Math.round(effPrice(row)))   // UAH з копійками (17467.8) — округлено, як на картці
    product.offers = {
      '@type': 'Offer',
      price: priceUah,
      priceCurrency: 'UAH',
      availability: row.in_stock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      url,
      seller: { '@type': 'Organization', name: 'Termojet' },
    }
  }
  const crumbs = [
    { name: en ? 'Home' : 'Головна', url: base },
    { name: en ? 'Catalog' : 'Каталог', url: `${base}/catalog` },
  ]
  if (cm) crumbs.push(...categoryCrumbs(cat, lang))
  crumbs.push({ name: loc.name, url })
  // Product без offers невалідний (schema-валідатори вимагають offers/review/aggregateRating
  // і без них rich-result неможливий) → для товарів без ціни віддаємо лише Breadcrumb+Organization.
  return hasPrice ? [product, buildBreadcrumb(crumbs), ORG_SCHEMA] : [buildBreadcrumb(crumbs), ORG_SCHEMA]
}

// FAQPage schema з таблиці faqs (локалізовано). Порожня таблиця → null (нема schema).
function buildFaqSchema(lang) {
  try {
    const rows = _db.prepare('SELECT question, answer, i18n FROM faqs ORDER BY sort ASC, created_at ASC').all()
    if (!rows.length) return null
    const mainEntity = rows.map(r => {
      let q = r.question, a = r.answer
      if (lang !== 'uk') {
        try { const t = JSON.parse(r.i18n || '{}').en; if (t) { q = t.question || q; a = t.answer || a } } catch { /* UA-фолбек */ }
      }
      return { '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } }
    })
    return { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity }
  } catch { return null }
}

function injectMeta(html, { title, desc, url, img, ogType = 'website', h1, bodyText, alternates, jsonLd }) {
  let out = img ? html.split(DEFAULT_OG_IMG).join(esc(img)) : html
  out = out
    .split(DEFAULT_TITLE).join(esc(title))
    .replace(/<link rel="canonical" href="[^"]*"\s*\/?>/, () => {
      // Повністю замінюємо тег canonical (включно з " />"), інакше лишається стрей-текст
      // "/>" і перший hreflang «проковтується» в незакритий canonical.
      let canon = `<link rel="canonical" href="${esc(url)}" />`
      if (alternates && alternates.length) {
        canon += alternates.map(alt =>
          `\n    <link rel="alternate" hreflang="${esc(alt.hreflang)}" href="${esc(alt.href)}" />`
        ).join('')
      }
      return canon
    })
    .replace(/(<meta name="description" content=")[^"]*(")/, `$1${esc(desc)}$2`)
    .replace(/(<meta property="og:url" content=")[^"]*(")/, `$1${esc(url)}$2`)
    .replace(/(<meta property="og:type" content=")[^"]*(")/, `$1${esc(ogType)}$2`)
    .replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${esc(desc)}$2`)
    .replace(/(<meta name="twitter:description" content=")[^"]*(")/, `$1${esc(desc)}$2`)
  if (h1) out = out.replace(/<h1>Termojet[^<]*<\/h1>/, `<h1>${esc(h1)}</h1>${bodyText ? `\n        <p>${esc(bodyText)}</p>` : ''}`)
  const scripts = jsonLdScripts(jsonLd)
  if (scripts) out = out.replace('</head>', `    ${scripts}\n  </head>`)
  return out
}

// Будує hreflang-альтернативи для ВСІХ мов (uk/en/pl/fr/de) + x-default.
// logicalPath — шлях БЕЗ мовного префікса (напр. '/catalog/termojet-box/...' або '/').
// x-default → українська (основний ринок).
function buildAlternates(logicalPath) {
  const p = (!logicalPath || logicalPath === '/') ? '' : logicalPath
  const alts = LANGS.map(lg => ({ hreflang: lg, href: langBase(lg) + p }))
  alts.push({ hreflang: 'x-default', href: SITE + p })
  return alts
}

// Назви+описи 15 категорій (uk + en; джерело — src/data/categories.js; бекенд CJS не імпортує ESM-фронт).
// Титул категорії: коротку назву доповнюємо обгорткою до SEO-мінімуму, але ріжемо
// саме ОБГОРТКУ і по слову. Раніше тут стояв `slice(0, 60)` по всьому рядку, і на
// категорії з трохи довшою назвою він з'їдав хвіст: «Cazane pe peleți — echipamente
// pentru centrale termice | Ter» — у видачі лишався обрубок без бренду.
function padCategoryTitle(name, wrap, limit = 60) {
  const full = `${name} — ${wrap} | Termojet`
  if (full.length <= limit) return full
  const room = limit - name.length - ' — '.length - ' | Termojet'.length
  if (room < 8) return `${name} | Termojet`
  const cut = wrap.slice(0, room)
  const sp = cut.lastIndexOf(' ')
  return `${name} — ${(sp > 0 ? cut.slice(0, sp) : cut).replace(/[\s,–—-]+$/, '')} | Termojet`
}

const CATEGORY_META = {
  'nasosni-hrupy': {
    name: 'Насосні групи', desc: 'Готові насосні вузли зі змішувачем і термостатикою для котелень та теплих підлог',
    nameEn: 'Pump Groups', descEn: 'Ready-made pump units with mixing and thermostatic control for boiler rooms',
    nameRo: 'Grupuri de pompare', descRo: 'Unități de pompare gata montate cu amestecare și control termostatic pentru centrale termice și pardoseli calde',
  },
  'hidravlichni-rozdilnyky': {
    name: 'Роздільники гідравлічні', desc: 'Гідравлічні стрілки для балансування потоків у котельних системах опалення',
    nameEn: 'Hydraulic Separators', descEn: 'Hydraulic separators for balancing flows in boiler heating systems',
    nameRo: 'Separatoare hidraulice', descRo: 'Separatoare hidraulice pentru echilibrarea debitelor în sistemele de încălzire ale centralelor termice',
  },
  'rozpodilchi-kolektory': {
    name: 'Розподільчі колектори', desc: 'Розподільчі колектори в теплоізоляції по потужності 25, 72, 105 та 175 кВт для котелень',
    nameEn: 'Distribution Manifolds', descEn: 'Distribution manifolds in insulation by capacity 25, 72, 105 and 175 kW for boiler rooms',
    nameRo: 'Colectoare de distribuție', descRo: 'Colectoare de distribuție termoizolate cu putere de 25, 72, 105 și 175 kW pentru centrale termice',
  },
  'kolektory-z-hidrostrilkoyu': {
    name: 'Розподільчі колектори з гідрострілкою', desc: 'Колектори з вбудованою гідрострілкою — компактний вузол розподілу для котельні',
    nameEn: 'Manifolds with Hydraulic Separator', descEn: 'Manifolds with an integrated hydraulic separator — a compact distribution unit',
    nameRo: 'Colectoare cu separator hidraulic', descRo: 'Colectoare cu separator hidraulic integrat — un modul compact de distribuție pentru centrala termică',
  },
  'termojet-box': {
    name: 'Модульні системи TERMOJET BOX', desc: 'Модульні системи TERMOJET BOX — компактні готові вузли обвʼязки котла для монтажу',
    nameEn: 'TERMOJET BOX Modular Systems', descEn: 'TERMOJET BOX modular systems — compact ready-made boiler connection units',
    nameRo: 'Sisteme modulare TERMOJET BOX', descRo: 'Sisteme modulare TERMOJET BOX — module compacte gata montate pentru racordarea centralei',
  },
  'termojet-mega': {
    name: 'Серія Termojet Mega (до 2200 кВт)', desc: 'Промислові системи опалення Termojet Mega потужністю до 2200 кВт для великих котелень',
    nameEn: 'Termojet Mega Series (up to 2200 kW)', descEn: 'Termojet Mega industrial heating systems up to 2200 kW for large boiler rooms',
    nameRo: 'Seria Termojet Mega (până la 2200 kW)', descRo: 'Sisteme industriale de încălzire Termojet Mega cu putere de până la 2200 kW pentru centrale termice mari',
  },
  'nasosy': {
    name: 'Насоси', desc: 'Циркуляційні насоси для систем опалення, теплої підлоги та котельних вузлів',
    nameEn: 'Pumps', descEn: 'Circulation pumps for heating systems, underfloor heating and boiler units',
    nameRo: 'Pompe', descRo: 'Pompe de circulație pentru sisteme de încălzire, pardoseală caldă și module de centrală termică',
  },
  // name = H1 і основа <title>; metaDesc — готовий meta description (uk), коли SEO-команда
  // дала його дослівно (ТЗ 02.10.2026), замість формули «desc. Termojet — …».
  'klapany': {
    name: 'Триходові та чотириходові змішувальні клапани', desc: 'Триходові та чотириходові поворотні змішувальні клапани Termojet DN20–DN50 для опалення і теплої підлоги',
    metaDesc: 'Триходові та чотириходові змішувальні клапани DN20–DN50 для опалення й теплої підлоги. Власне виробництво Termojet з 2002 року, доставка по Україні',
    nameEn: '3-Way & 4-Way Mixing Valves', descEn: 'Termojet DN20–DN50 3-way and 4-way rotary mixing valves for heating and underfloor heating',
    nameRo: 'Vane de amestec cu 3 și 4 căi', descRo: 'Vane rotative de amestec cu 3 și 4 căi Termojet DN20–DN50 pentru încălzire și încălzire prin pardoseală',
  },
  // Окремі категорії з «Клапанів» (13.11.2026): електроприводи, термостатичні TMV, зональні клапани.
  'elektropryvody-dlya-zmishuvalnyh-klapaniv': {
    name: 'Електроприводи для змішувальних клапанів', desc: 'Електроприводи Termojet 401N, 405N, 411, 412N і 413 для триходових, чотириходових і зональних клапанів: 230 або 24 В, 3-точкове, двопозиційне та 0–10 В керування',
    metaTitle: 'Електроприводи для змішувальних клапанів — купити в Termojet',
    metaDesc: 'Електроприводи Termojet 401N, 405N, 411, 412N і 413 для змішувальних і зональних клапанів: 230 або 24 В, 3-точкове і 0–10 В керування. Доставка по Україні',
    nameEn: 'Actuators for Mixing Valves', descEn: 'Termojet 401N, 405N, 411, 412N and 413 electric actuators for 3-way, 4-way and zone valves: 230 or 24 V, 3-point, on/off and 0–10 V control',
    nameRo: 'Servomotoare pentru vane de amestec', descRo: 'Servomotoare electrice Termojet 401N, 405N, 411, 412N și 413 pentru vane cu 3 căi, cu 4 căi și de zonă: 230 sau 24 V, comandă în 3 puncte, tot-sau-nimic și 0–10 V',
  },
  'termostatychni-tryhodovi-klapany': {
    name: 'Термостатичні триходові клапани', desc: 'Термостатичні триходові змішувальні клапани Termojet TMV ¾" і 1" на 20–43 °C і 35–60 °C: підтримують температуру без електроприводу, для гарячої води й опалення',
    metaTitle: 'Термостатичні триходові клапани — купити в Termojet',
    metaDesc: 'Термостатичні триходові клапани Termojet TMV ¾" і 1" на 20–43 і 35–60 °C: тримають температуру без електроприводу. Власне виробництво з 2002 року, доставка по Україні',
    nameEn: 'Thermostatic 3-Way Valves', descEn: 'Termojet TMV thermostatic 3-way mixing valves, ¾" and 1", for 20–43 °C and 35–60 °C: they hold the temperature without an actuator, for hot water and heating',
    nameRo: 'Vane termostatice cu 3 căi', descRo: 'Vane de amestec termostatice cu 3 căi Termojet TMV ¾" și 1" pentru 20–43 °C și 35–60 °C: mențin temperatura fără servomotor, pentru apă caldă și încălzire',
  },
  'zonalni-klapany-z-elektropryvodom': {
    name: 'Триходові зональні клапани з електроприводом', desc: 'Триходові зональні клапани Termojet DN25 і DN32 з електроприводом 230 В для зонального керування опаленням і ГВП',
    metaTitle: 'Триходові зональні клапани з електроприводом — купити в Termojet',
    metaDesc: 'Триходові зональні клапани DN25 і DN32 з електроприводом 230 В для зонального керування опаленням і ГВП. Власне виробництво Termojet з 2002 року, доставка по Україні',
    nameEn: '3-Way Zone Valves with Actuator', descEn: 'Termojet DN25 and DN32 3-way zone valves with a 230 V electric actuator for zone control of heating and DHW',
    nameRo: 'Vane de zonă cu 3 căi cu servomotor', descRo: 'Vane de zonă cu 3 căi Termojet DN25 și DN32 cu servomotor de 230 V pentru controlul zonal al încălzirii și al apei calde menajere',
  },
  'balansuval-klapany': {
    name: 'Статичний балансувальний клапан', desc: 'Статичні балансувальні клапани для рівномірного розподілу теплоносія в системі',
    nameEn: 'Static Balancing Valve', descEn: 'Static balancing valves for even heat carrier distribution across the system',
    nameRo: 'Vană statică de echilibrare', descRo: 'Vane statice de echilibrare pentru distribuția uniformă a agentului termic în sistem',
  },
  'separatory': {
    name: 'Сепаратори', desc: 'Шламові та повітряні сепаратори для очищення теплоносія й захисту обладнання',
    nameEn: 'Separators', descEn: 'Sludge and air separators for coolant cleaning and equipment protection',
    nameRo: 'Separatoare', descRo: 'Separatoare de nămol și de aer pentru purificarea agentului termic și protecția echipamentelor',
  },
  'zonalne-keruvannya': {
    name: 'Термостати та зональне керування', desc: 'Термостати, програматори та центри комутації для зонального керування опаленням',
    nameEn: 'Thermostats & Zone Control', descEn: 'Thermostats, programmers and switching centers for zone heating control',
    nameRo: 'Termostate și control zonal', descRo: 'Termostate, programatoare și centre de comutare pentru controlul zonal al încălzirii',
  },
  // Хаб (13.11.2026): труба PE-RT, скоби, фольга; hub — дочірні категорії (посилання в SSR-lite)
  'kolektory-pidloha': {
    name: 'Система підлогового опалення', desc: 'Труба, матеріали для монтажу та все для теплої підлоги: колектори, змішувальні вузли, шафи',
    hub: ['kolektor-dlya-teployi-pidlogy', 'kolektor-dlya-radiatornogo-opalennya', 'zmishuvalnyj-vuzol-dlya-teployi-pidlogy', 'shafa-kolektorna', 'yevrokonusy-ta-bajpas'],
    nameEn: 'Underfloor Heating System', descEn: 'Pipe, installation materials and everything for underfloor heating: manifolds, mixing units, cabinets',
    nameRo: 'Sistem de încălzire prin pardoseală', descRo: 'Țeavă, materiale de montaj și tot ce trebuie pentru încălzirea prin pardoseală: distribuitoare, grupuri de amestec, cutii',
  },
  // Окрема категорія (13.11.2026): колектори з кранами TJ-R-W-02..12 і комплект кранів 200085 — з kolektory-pidloha.
  'kolektor-dlya-radiatornogo-opalennya': {
    name: 'Колектор для радіаторного опалення', desc: 'Колектори Termojet з кранами з нержавіючої сталі на 2–12 виходів для радіаторного опалення та комплект кранів до колектора',
    metaTitle: 'Колектор для радіаторного опалення — купити в Termojet',
    metaDesc: 'Колектори з кранами з нержавіючої сталі на 2–12 виходів для радіаторного опалення й комплект кранів. Власне виробництво Termojet з 2002 року, доставка по Україні',
    nameEn: 'Radiator Heating Manifold', descEn: 'Termojet stainless steel manifolds with valves for 2–12 outlets for radiator heating, plus a valve kit for the manifold',
    nameRo: 'Distribuitor pentru încălzire cu radiatoare', descRo: 'Distribuitoare Termojet din oțel inoxidabil cu robinete pentru 2–12 ieșiri pentru încălzirea cu radiatoare și set de robinete pentru distribuitor',
  },
  // Окрема категорія під ключ «колектор для теплої підлоги» (SEO, 16.10.2026): колектори
  // з витратомірами TJ-W. title/description/H1 — з SEO-шаблону (src/data/category-landing.json).
  'kolektor-dlya-teployi-pidlogy': {
    name: 'Колектор для теплої підлоги', desc: 'Колектори Termojet з витратомірами з нержавіючої сталі AISI 304 на 2–15 виходів для теплої підлоги',
    nameEn: 'Underfloor Heating Manifold', descEn: 'Termojet stainless steel AISI 304 manifolds with flow meters for 2–15 underfloor heating circuits',
    nameRo: 'Distribuitor pentru încălzire prin pardoseală', descRo: 'Distribuitoare Termojet din oțel inoxidabil AISI 304 cu debitmetre pentru 2–15 circuite de încălzire prin pardoseală',
  },
  // Окрема категорія під ключі «євроконус» / «байпас для опалення» (SEO, 16.10.2026).
  // title/description/H1 — з SEO-шаблону (src/data/category-landing.json).
  'yevrokonusy-ta-bajpas': {
    name: 'Євроконуси та байпас', desc: 'Євроконуси Termojet 16×2.0 та 20×2.0 і байпас для колектора теплої підлоги',
    nameEn: 'Eurocones and Bypass', descEn: 'Termojet 16×2.0 and 20×2.0 eurocones and a bypass for underfloor heating manifolds',
    nameRo: 'Euroconuri și bypass', descRo: 'Euroconuri Termojet 16×2.0 și 20×2.0 și bypass pentru distribuitorul de încălzire prin pardoseală',
  },
  'zmishuvalnyj-vuzol-dlya-teployi-pidlogy': {
    name: 'Змішувальний вузол для теплої підлоги', desc: 'Насосно-змішувальні вузли Termojet TJ-MU для колектора теплої підлоги: знижують температуру теплоносія від котла чи теплового насоса до 20–60 °C. Циркуляційний насос у комплект не входить',
    metaDesc: 'Змішувальний вузол для теплої підлоги Termojet TJ-MU: термостатичне регулювання 20–60 °C для колектора. Власне виробництво з 2002 року, доставка по Україні',
    nameEn: 'Underfloor Heating Mixing Unit', descEn: 'Termojet TJ-MU pump mixing units for underfloor heating manifolds: they lower the flow temperature from a boiler or heat pump to 20–60 °C. The circulation pump is not included',
    nameRo: 'Grup de amestec pentru încălzire prin pardoseală', descRo: 'Grupuri de pompare și amestec Termojet TJ-MU pentru colectorul de încălzire prin pardoseală: coboară temperatura agentului de la cazan sau pompa de căldură la 20–60 °C. Pompa de circulație nu este inclusă',
  },
  // Окрема категорія під ключ «колекторна шафа» (SEO, 11.10.2026). Без parent з 06.11.2026 —
  // у BreadcrumbList лише Каталог → категорія; h1/metaTitle — для uk (SEO-шаблон, src/data/category-landing.json).
  'shafa-kolektorna': {
    name: 'Колекторна шафа', h1: 'Колекторна шафа для теплої підлоги',
    metaTitle: 'Колекторна шафа для теплої підлоги — купити в Termojet',
    desc: 'Внутрішні (вбудовані) та зовнішні (накладні) колекторні шафи Termojet на 2–16 виходів для колектора теплої підлоги й опалення',
    metaDesc: 'Внутрішні (вбудовані) та зовнішні шафи колекторні на 2–16 виходів. 7 типорозмірів, таблиця розмірів, власне виробництво з 2002 року. Доставка по Україні.',
    nameEn: 'Manifold Cabinet', descEn: 'Termojet flush-mounted and surface-mounted manifold cabinets for 2–16 outlets, for underfloor heating and heating manifolds',
    nameRo: 'Cutie pentru distribuitor', descRo: 'Cutii Termojet încastrate și aplicate pentru distribuitoare cu 2–16 ieșiri, pentru încălzire prin pardoseală și încălzire',
  },
  'avtomatyka': {
    name: 'Автоматика котельного обладнання', desc: 'Контролери, датчики та системи управління котлами й котельним обладнанням',
    nameEn: 'Boiler Equipment Automation', descEn: 'Controllers, sensors and management systems for boilers and boiler equipment',
    nameRo: 'Automatizare echipamente centrală termică', descRo: 'Controlere, senzori și sisteme de gestiune pentru centrale termice și echipamentele aferente',
  },
  'dodatkove': {
    name: 'Додаткове обладнання', desc: 'Аксесуари, кріплення та супутні товари для монтажу котельного обладнання',
    nameEn: 'Additional Equipment', descEn: 'Accessories, fittings and related products for boiler equipment installation',
    nameRo: 'Echipamente suplimentare', descRo: 'Accesorii, elemente de fixare și produse conexe pentru montajul echipamentelor de centrală termică',
  },
  'peletni-kotly': {
    name: 'Пелетні котли', desc: 'Автоматичні котли на деревні пелети класу 5 з модуляцією потужності та керуванням через Wi-Fi',
    nameEn: 'Pellet Boilers', descEn: 'Automatic wood pellet boilers, class 5, with power modulation and Wi-Fi control',
    nameRo: 'Cazane pe peleți', descRo: 'Cazane automate pe peleți din lemn, clasa 5, cu modulare a puterii și control Wi-Fi',
  },
  'rozprodazh': {
    name: 'Акція', desc: 'Обладнання Termojet за акційними цінами — колектори, насосні групи та клапани',
    nameEn: 'Sale', descEn: 'Termojet equipment at special prices — manifolds, pump groups and valves',
    nameRo: 'Promoție', descRo: 'Echipamente Termojet la prețuri promoționale — colectoare, grupuri de pompare și vane',
  },
}

// Статичні сторінки — унікальні title/description (усувають дубль generic на не-товарних).
const STATIC_META = {
  '/': { title: 'Termojet — Виробник обладнання для котелень', desc: 'Termojet — український виробник обладнання для котелень: насосні групи, колектори, гідрострілки, сепаратори, клапани, автоматика. Виробництво з 2002 року.' },
  '/catalog': { title: 'Каталог обладнання для котелень | Termojet', desc: 'Каталог Termojet: насосні групи, колектори, гідрострілки, клапани, сепаратори, автоматика. Власне виробництво з 2002 року.' },
  '/about': { title: 'Про компанію Termojet — виробник з 2002 року', desc: 'Termojet — український виробник обладнання для котелень з 2002 року: власне виробництво, інженерна підтримка, гарантія.' },
  '/contacts': { title: 'Контакти Termojet — звʼязатися з виробником', desc: 'Контакти Termojet: телефони, адреса, форма звʼязку. Консультація з підбору обладнання для котелень.' },
  '/blog': { title: 'Блог Termojet — опалення, котельні, монтаж', desc: 'Статті Termojet про опалення, котельні, монтаж систем, новини компанії та галузеві виставки.' },
  '/service': { title: 'Сервіс і гарантія на обладнання Termojet для котелень', desc: 'Сервісне обслуговування та гарантія на обладнання Termojet для котелень.' },
  '/faq': { title: 'Часті питання про обладнання Termojet (FAQ)', desc: 'Відповіді на часті питання про обладнання Termojet: підбір, монтаж, доставка, гарантія.' },
  '/delivery': { title: 'Доставка й оплата обладнання Termojet по Україні', desc: 'Умови доставки й оплати обладнання Termojet по Україні.' },
  '/files': { title: 'Документація та каталоги обладнання Termojet', desc: 'Технічна документація, каталоги та інструкції на обладнання Termojet.' },
  '/oem': { title: 'OEM-виробництво під приватною маркою | Termojet', desc: 'OEM-виробництво обладнання для котелень під приватною маркою від Termojet.' },
  '/partners': { title: 'Дилерам і партнерам Termojet — умови співпраці', desc: 'Співпраця з Termojet: умови для дилерів, інсталяторів і партнерів.' },
  '/portfolio': { title: 'Наші проекти — котельні та системи опалення Termojet', desc: 'Реалізовані проекти котелень і систем опалення з обладнанням Termojet.' },
  '/returns': { title: 'Повернення й обмін обладнання Termojet — умови', desc: 'Умови повернення й обміну обладнання Termojet.' },
  '/terms': { title: 'Умови використання сайту та придбання Termojet', desc: 'Умови використання сайту та придбання обладнання Termojet.' },
  '/privacy': { title: 'Політика конфіденційності та обробка даних | Termojet', desc: 'Політика конфіденційності та обробки персональних даних Termojet.' },
  '/navchannya': { title: 'Навчання та тренінги Termojet для монтажників', desc: 'Навчальні матеріали й тренінги Termojet з монтажу та підбору обладнання для котелень.' },
  '/reviews': { title: 'Відгуки клієнтів про обладнання Termojet', desc: 'Реальні відгуки клієнтів про обладнання Termojet для котелень: якість, монтаж, сервіс, співпраця.' },
  // Єдина сторінка з власною og-картинкою: посилання на неї шлють партнерам, і в
  // месенджері має розкриватись картка про прайс, а не загальне фото з портфоліо.
  '/prays': {
    title: 'Прайс-лист Termojet — завантажити актуальні ціни',
    desc: 'Актуальний прайс-лист Termojet у форматі Excel: 417 позицій обладнання для котелень. Ціни діють з 8 вересня 2026, рекомендовані роздрібні, з ПДВ.',
    img: `${SITE}/og-prays.png`,
  },
}

// EN-версії статичних сторінок (для /en/...). Немає запису → фолбек на UA STATIC_META.
const STATIC_META_EN = {
  '/': { title: 'Termojet — Boiler Room Equipment Manufacturer', desc: 'Termojet — Ukrainian manufacturer of boiler room equipment: pump groups, manifolds, hydraulic separators, valves, automation. In production since 2002.' },
  '/catalog': { title: 'Boiler Room Equipment Catalog | Termojet', desc: 'Termojet catalog: pump groups, manifolds, hydraulic separators, valves, separators, automation. Own production since 2002.' },
  '/about': { title: 'About Termojet — Manufacturer Since 2002', desc: 'Termojet — Ukrainian boiler room equipment manufacturer since 2002: own production, engineering support, warranty.' },
  '/contacts': { title: 'Contact Termojet — Reach the Manufacturer', desc: 'Termojet contacts: phone, address, contact form. Consultation on selecting boiler room equipment.' },
  '/blog': { title: 'Termojet Blog — Heating, Boiler Rooms, Installation', desc: 'Termojet articles on heating, boiler rooms, system installation, company news and industry exhibitions.' },
  '/service': { title: 'Service and Warranty on Termojet Equipment', desc: 'Service and warranty for Termojet boiler room equipment.' },
  '/faq': { title: 'Frequently Asked Questions about Termojet (FAQ)', desc: 'Answers to common questions about Termojet equipment: selection, installation, delivery, warranty.' },
  '/delivery': { title: 'Delivery and Payment for Termojet Equipment', desc: 'Delivery and payment terms for Termojet equipment across Ukraine.' },
  '/files': { title: 'Documentation and Catalogs of Termojet Equipment', desc: 'Technical documentation, catalogs and manuals for Termojet equipment.' },
  '/oem': { title: 'OEM Manufacturing under Private Label | Termojet', desc: 'OEM manufacturing of boiler room equipment under private label by Termojet.' },
  '/partners': { title: 'For Dealers and Partners — Termojet Cooperation', desc: 'Cooperation with Termojet: terms for dealers, installers and partners.' },
  '/portfolio': { title: 'Our Projects — Boiler Rooms & Heating by Termojet', desc: 'Completed boiler room and heating system projects with Termojet equipment.' },
  '/returns': { title: 'Returns and Exchange of Termojet Equipment', desc: 'Return and exchange terms for Termojet equipment.' },
  '/terms': { title: 'Terms of Use of the Site and Purchase | Termojet', desc: 'Terms of use of the website and purchase of Termojet equipment.' },
  '/privacy': { title: 'Privacy Policy and Data Processing | Termojet', desc: 'Privacy policy and personal data processing at Termojet.' },
  '/navchannya': { title: 'Training and Workshops by Termojet for Installers', desc: 'Training materials and workshops by Termojet on installation and selection of boiler room equipment.' },
  '/reviews': { title: 'Customer Reviews of Termojet Equipment', desc: 'Real customer reviews of Termojet boiler room equipment: quality, installation, service, cooperation.' },
}

// RO-версії статичних сторінок (для /ro/...). Немає запису → фолбек на STATIC_META_EN, потім UA STATIC_META.
const STATIC_META_RO = {
  '/': { title: 'Termojet — Producător de Echipamente pentru Centrale Termice', desc: 'Termojet — producător ucrainean de echipamente pentru centrale termice: grupuri de pompare, colectoare, separatoare hidraulice, vane, automatizare. În producție din 2002.' },
  '/catalog': { title: 'Catalog de Echipamente pentru Centrale Termice | Termojet', desc: 'Catalog Termojet: grupuri de pompare, colectoare, separatoare hidraulice, vane, separatoare, automatizare. Producție proprie din 2002.' },
  '/about': { title: 'Despre Termojet — Producător din 2002', desc: 'Termojet — producător ucrainean de echipamente pentru centrale termice din 2002: producție proprie, suport tehnic, garanție.' },
  '/contacts': { title: 'Contact Termojet — Legătura cu Producătorul', desc: 'Contactele Termojet: telefon, adresă, formular de contact. Consultanță pentru alegerea echipamentelor de centrală termică.' },
  '/blog': { title: 'Blog Termojet — Încălzire, Centrale Termice, Montaj', desc: 'Articole Termojet despre încălzire, centrale termice, montajul sistemelor, noutăți ale companiei și expoziții de profil.' },
  '/service': { title: 'Service și Garanție pentru Echipamentele Termojet', desc: 'Service și garanție pentru echipamentele de centrală termică Termojet.' },
  '/faq': { title: 'Întrebări Frecvente despre Termojet (FAQ)', desc: 'Răspunsuri la întrebările frecvente despre echipamentele Termojet: alegere, montaj, livrare, garanție.' },
  '/delivery': { title: 'Livrare și Plată pentru Echipamentele Termojet', desc: 'Condiții de livrare și plată pentru echipamentele Termojet pe teritoriul Ucrainei.' },
  '/files': { title: 'Documentație și Cataloage ale Echipamentelor Termojet', desc: 'Documentație tehnică, cataloage și manuale pentru echipamentele Termojet.' },
  '/oem': { title: 'Producție OEM sub Marcă Privată | Termojet', desc: 'Producție OEM de echipamente pentru centrale termice sub marcă privată de la Termojet.' },
  '/partners': { title: 'Pentru Dealeri și Parteneri — Colaborare Termojet', desc: 'Colaborare cu Termojet: condiții pentru dealeri, instalatori și parteneri.' },
  '/portfolio': { title: 'Proiectele Noastre — Centrale Termice și Încălzire Termojet', desc: 'Proiecte finalizate de centrale termice și sisteme de încălzire cu echipamente Termojet.' },
  '/returns': { title: 'Returnare și Schimb al Echipamentelor Termojet', desc: 'Condiții de returnare și schimb pentru echipamentele Termojet.' },
  '/terms': { title: 'Termeni de Utilizare a Site-ului și Achiziție | Termojet', desc: 'Termeni de utilizare a site-ului și de achiziție a echipamentelor Termojet.' },
  '/privacy': { title: 'Politica de Confidențialitate și Prelucrarea Datelor | Termojet', desc: 'Politica de confidențialitate și de prelucrare a datelor cu caracter personal la Termojet.' },
  '/navchannya': { title: 'Instruire și Ateliere Termojet pentru Instalatori', desc: 'Materiale de instruire și ateliere Termojet privind montajul și alegerea echipamentelor de centrală termică.' },
  '/reviews': { title: 'Recenzii ale Clienților despre Echipamentele Termojet', desc: 'Recenzii reale ale clienților despre echipamentele Termojet pentru centrale termice: calitate, montaj, service, colaborare.' },
}

// ── SSR-lite: серверний семантичний HTML сторінки у #seo-content ────────────────
// Ціна в грн: UAH як є, EUR конвертуємо (як SEO-схема/сайт).
// Ціна, за якою товар реально продається: акційна, якщо sale_price > 0 і менша за звичайну —
// дзеркало src/utils/sale.js → effectivePrice (інакше розмітка/SSR показували б не ту ціну, що сайт)
function effPrice(row) {
  const base = Number(row.price), sale = Number(row.sale_price)
  return sale > 0 && (!base || sale < base) ? sale : base
}
function priceToUah(price, currency, eurRate) {
  if (!(price && Number(price) > 0)) return null
  return currency === 'EUR' && eurRate ? Math.round(Number(price) * eurRate) : Math.round(Number(price))
}

// Навігація на основні розділи (внутрішні лінки для краулерів; локалізована).
function seoNav(lang) {
  const b = langBase(lang)
  const links = [
    ['/catalog', pickL(lang, 'Каталог', 'Catalog', 'Catalog')],
    ['/catalog/nasosni-hrupy', pickL(lang, 'Насосні групи', 'Pump groups', 'Grupuri de pompare')],
    ['/catalog/rozpodilchi-kolektory', pickL(lang, 'Розподільчі колектори', 'Manifolds', 'Colectoare')],
    ['/catalog/hidravlichni-rozdilnyky', pickL(lang, 'Гідравлічні розділювачі', 'Hydraulic separators', 'Separatoare hidraulice')],
    ['/catalog/separatory', pickL(lang, 'Сепаратори', 'Separators', 'Separatoare')],
    ['/catalog/nasosy', pickL(lang, 'Насоси', 'Pumps', 'Pompe')],
    ['/blog', pickL(lang, 'Блог', 'Blog', 'Blog')],
    ['/about', pickL(lang, 'Про компанію', 'About', 'Despre companie')],
    ['/contacts', pickL(lang, 'Контакти', 'Contacts', 'Contacte')],
  ]
  return `<nav aria-label="${esc(pickL(lang, 'Основні розділи', 'Main sections', 'Secțiuni principale'))}">${links.map(([h, t]) => `<a href="${b}${h}">${esc(t)}</a>`).join('')}</nav>`
}

// Повний семантичний HTML товару → в #seo-content. Дані ті самі, що на сторінці/у JSON-LD.
function buildProductSeoContent(row, loc, { cat, lang, eurRate, related }) {
  const en = lang !== 'uk'
  const base = langBase(lang)
  const cm = CATEGORY_META[cat]
  const catName = cm ? pickL(lang, cm.name, cm.nameEn, cm.nameRo) : cat
  const catUrl = `${base}/catalog/${encodeURIComponent(cat)}`
  const img = absImg(row.image)
  const priceUah = priceToUah(effPrice(row), row.currency, eurRate)

  let specsHtml = ''
  try {
    const specs = JSON.parse(row.specs || '{}')
    const rows = Object.entries(specs).filter(([k, v]) => k && v != null && String(v) !== '' && !/^артикул|^назва|^article|^name/i.test(k))
    if (rows.length) {
      specsHtml = `<h2>${en ? 'Specifications' : 'Технічні характеристики'}</h2><table><tbody>${
        rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(String(v))}</td></tr>`).join('')
      }</tbody></table>`
    }
  } catch { /* без таблиці */ }

  let relHtml = ''
  if (related && related.length) {
    relHtml = `<h2>${en ? 'Related products' : 'Схожі товари'}</h2><ul>${
      related.map(r => {
        const rp = priceToUah(effPrice(r), r.currency, eurRate)
        return `<li><a href="${base}/catalog/${encodeURIComponent(cat)}/${encodeURIComponent(r.slug)}">${esc(r.name)}</a>${rp ? ` — ${rp} ${en ? 'UAH' : 'грн'}` : ''}</li>`
      }).join('')
    }</ul>`
  }

  const breadcrumb = `<nav aria-label="${en ? 'Breadcrumb' : 'Хлібні крихти'}"><a href="${base}/">${en ? 'Home' : 'Головна'}</a> / <a href="${base}/catalog">${en ? 'Catalog' : 'Каталог'}</a> / <a href="${catUrl}">${esc(catName)}</a></nav>`

  return `<div id="seo-content">
    ${breadcrumb}
    <h1>${esc(loc.name)}</h1>
    ${img ? `<img src="${esc(img)}" alt="${esc(loc.name)}" width="360" height="360" loading="lazy" />` : ''}
    ${row.sku ? `<p>${en ? 'SKU' : 'Артикул'}: ${esc(row.sku)}</p>` : ''}
    ${priceUah ? `<p><strong>${en ? 'Price' : 'Ціна'}: ${priceUah} ${en ? 'UAH' : 'грн'}</strong></p>` : ''}
    <p>${en ? 'Availability' : 'Наявність'}: ${row.in_stock ? (en ? 'In stock' : 'В наявності') : (en ? 'On order' : 'Під замовлення')}</p>
    ${loc.description || loc.short_desc ? `<div>${loc.description || loc.short_desc}</div>` : ''}
    ${specsHtml}
    ${relHtml}
    ${seoNav(lang)}
  </div>`
}

// Сітка товарів категорії → #seo-content (усі внутрішні лінки + ціни для краулерів).
function buildCategorySeoContent(cm, { cat, lang, products, eurRate }) {
  const en = lang !== 'uk'
  const base = langBase(lang)
  const catName = pickL(lang, cm.name, cm.nameEn, cm.nameRo)
  const catDesc = pickL(lang, cm.desc, cm.descEn, cm.descRo)
  const breadcrumb = `<nav aria-label="${en ? 'Breadcrumb' : 'Хлібні крихти'}"><a href="${base}/">${en ? 'Home' : 'Головна'}</a> / <a href="${base}/catalog">${en ? 'Catalog' : 'Каталог'}</a></nav>`
  const grid = products && products.length
    ? `<ul>${products.map(p => {
        const pu = priceToUah(effPrice(p), p.currency, eurRate)
        return `<li><a href="${base}/catalog/${encodeURIComponent(cat)}/${encodeURIComponent(p.slug)}">${esc(p.name)}</a>${pu ? ` — ${pu} ${en ? 'UAH' : 'грн'}` : ''}</li>`
      }).join('')}</ul>`
    : ''
  // Хаб: посилання на дочірні категорії (CATEGORY_META[..].hub)
  const hubHtml = (cm.hub || []).length
    ? `<h2>${en ? 'Subcategories' : 'Підкатегорії'}</h2><ul>${cm.hub.filter(h => CATEGORY_META[h]).map(h => {
        const hm = CATEGORY_META[h]
        return `<li><a href="${base}/catalog/${encodeURIComponent(h)}">${esc(pickL(lang, hm.name, hm.nameEn, hm.nameRo))}</a></li>`
      }).join('')}</ul>`
    : ''
  return `<div id="seo-content">
    ${breadcrumb}
    <h1>${esc(catName)}</h1>
    <p>${esc(catDesc)}</p>
    ${hubHtml}
    ${products && products.length ? `<h2>${en ? 'Products in this category' : 'Товари категорії'} (${products.length})</h2>${grid}` : ''}
    ${seoNav(lang)}
  </div>`
}

// Універсальний #seo-content для сторінки (стаття блогу / статична): H1 + контент + nav.
function buildPageSeoContent({ lang, h1, bodyHtml }) {
  return `<div id="seo-content">
    <h1>${esc(h1)}</h1>
    ${bodyHtml || ''}
    ${seoNav(lang)}
  </div>`
}

// ── Дані блоків головної/про-нас (дзеркало src/data/homeContent.js + about.js;
// бекенд CJS не імпортує ESM-фронт). uk + en; pl/fr/de → en (fallback). ────────
const HOME_STATS = {
  uk: [['23 роки', 'На ринку котельного обладнання'], ['16 країн', 'Експорт у Європу — філія в Польщі'], ['50+', 'Проєктів укомплектовано'], ['70 000+', 'Виробів на рік на заводі']],
  en: [['23 years', 'In the boiler equipment market'], ['16 countries', 'Export to Europe — branch in Poland'], ['50+', 'Projects fully equipped'], ['70,000+', 'Units produced per year']],
  ro: [['23 de ani', 'Pe piața echipamentelor pentru centrale termice'], ['16 țări', 'Export în Europa — filială în Polonia'], ['50+', 'Proiecte echipate integral'], ['70 000+', 'Produse pe an la fabrică']],
}
const HOME_ADVANTAGES = {
  uk: [
    ['Власне виробництво', 'Завод 3 000 м² у Києві та Житомирі. Повний цикл від металу до готового вузла.'],
    ['Гарантія якості', 'Кожна одиниця проходить вихідний контроль. ISO 9001:2015, CE.'],
    ['Наявність на складі', 'Склад 2 500 м². Більшість позицій відвантажуємо наступного дня.'],
    ['Міжнародний досвід', 'Поставки в 15 країн ЄС. Офіс у Польщі з 2018 року.'],
    ['Технічна підтримка', 'Інженерна підтримка на всіх етапах. Підбір під ваш проєкт.'],
    ['Комплексні рішення', 'TERMOJET BOX, Mini, Mega — від 30 кВт до 2 МВт.'],
  ],
  en: [
    ['In-house manufacturing', 'Factory of 3,000 m² in Kyiv and Zhytomyr. Full cycle from raw metal to finished unit.'],
    ['Quality assurance', 'Every unit passes final inspection. ISO 9001:2015, CE.'],
    ['In-stock availability', 'Warehouse of 2,500 m². Most items ship next day.'],
    ['International experience', 'Deliveries to 15 EU countries. Office in Poland since 2018.'],
    ['Technical support', 'Engineering support at every stage. Selection for your project.'],
    ['Complete solutions', 'TERMOJET BOX, Mini, Mega — from 30 kW to 2 MW.'],
  ],
  ro: [
    ['Producție proprie', 'Fabrică de 3 000 m² la Kiev și Jîtomîr. Ciclu complet de la metal brut la ansamblul finit.'],
    ['Garanția calității', 'Fiecare unitate trece controlul final. ISO 9001:2015, CE.'],
    ['Disponibilitate pe stoc', 'Depozit de 2 500 m². Majoritatea produselor se expediază a doua zi.'],
    ['Experiență internațională', 'Livrări în 15 țări din UE. Birou în Polonia din 2018.'],
    ['Suport tehnic', 'Suport de inginerie la fiecare etapă. Selecție pentru proiectul dvs.'],
    ['Soluții complete', 'TERMOJET BOX, Mini, Mega — de la 30 kW la 2 MW.'],
  ],
}
const ABOUT_TIMELINE = [
  [2002, 'Заснування компанії Termojet у Києві. Перша продукція — насосні групи та гідравлічні роздільники.', 'Termojet founded in Kyiv. First products — pump groups and hydraulic separators.', 'Fondarea companiei Termojet la Kiev. Primele produse — grupuri de pompare și separatoare hidraulice.'],
  [2005, 'Відкрито власний виробничий цех площею 1 000 м². Початок серійного виробництва розподільчих колекторів.', 'Opened own 1,000 m² workshop. Start of serial production of distribution manifolds.', 'Deschiderea propriei hale de producție de 1 000 m². Începutul producției de serie a colectoarelor de distribuție.'],
  [2008, 'Перші поставки в країни Євросоюзу. Сертифікація продукції за стандартами ЄС.', 'First deliveries to EU countries. Product certification to EU standards.', 'Primele livrări în țările Uniunii Europene. Certificarea produselor conform standardelor UE.'],
  [2012, 'Розширення виробництва до 3 000 м². Запуск автоматизованих ліній. Потужність — 70 000+ одиниць на рік.', 'Production expanded to 3,000 m². Automated lines launched. Capacity — 70,000+ units per year.', 'Extinderea producției la 3 000 m². Lansarea liniilor automatizate. Capacitate — peste 70 000 de unități pe an.'],
  [2015, 'Оснащено 10 000-у котельню обладнанням Termojet. Запуск серії TERMOJET Mega для промислових об\'єктів.', '10,000th boiler room equipped by Termojet. Launch of the TERMOJET Mega series for industrial facilities.', 'A 10 000-a centrală termică echipată cu produse Termojet. Lansarea seriei TERMOJET Mega pentru obiective industriale.'],
  [2018, 'Відкрито офіс у Забже (Польща) для обслуговування ринків Центральної та Східної Європи.', 'Office opened in Zabrze (Poland) to serve Central and Eastern European markets.', 'Deschiderea unui birou la Zabrze (Polonia) pentru deservirea piețelor din Europa Centrală și de Est.'],
  [2022, 'Попри повномасштабне вторгнення виробництво не зупинялось. Termojet забезпечує критичну інфраструктуру України.', 'Despite the full-scale invasion, production never stopped. Termojet supplies Ukraine\'s critical infrastructure.', 'În ciuda invaziei pe scară largă, producția nu s-a oprit. Termojet asigură infrastructura critică a Ucrainei.'],
  [2024, '50 000+ оснащених об\'єктів. Експорт у 15 країн ЄС. ~100 працівників. Флагман українського виробництва.', '50,000+ equipped facilities. Export to 15 EU countries. ~100 employees. A flagship of Ukrainian manufacturing.', 'Peste 50 000 de obiective echipate. Export în 15 țări din UE. ~100 de angajați. Un lider al producției ucrainene.'],
]
const ABOUT_LEGAL = {
  uk: [['Повна назва', 'Товариство з обмеженою відповідальністю «Софіївка Монтаж»'], ['Скорочена назва', 'ТОВ «Софіївка Монтаж»'], ['Юридична адреса', '08131, Київська обл., Бучанський р-н, с. Софіївська Борщагівка, вул. Київська, буд. 3'], ['Email', 'termojet@sofievka.kiev.ua']],
  en: [['Full name', 'Sofiivka Montazh LLC'], ['Short name', 'Sofiivka Montazh LLC'], ['Registered address', '08131, Kyiv Oblast, Bucha District, Sofiivska Borshchahivka, Kyivska St., 3'], ['Email', 'termojet@sofievka.kiev.ua']],
  ro: [['Denumire completă', 'Societatea cu Răspundere Limitată «Sofiivka Montaj»'], ['Denumire prescurtată', 'SRL «Sofiivka Montaj»'], ['Adresă juridică', '08131, regiunea Kiev, raionul Bucea, s. Sofiivska Borșciahivka, str. Kiivska, nr. 3'], ['Email', 'termojet@sofievka.kiev.ua']],
}

// Головна: інтро + сітка категорій + переваги (Чому обирають Termojet) + показники.
function buildHomeContent(lang) {
  const base = langBase(lang)
  const intro = pickL(
    lang,
    'Termojet — український виробник систем швидкого монтажу для котелень з 2002 року: насосні групи, розподільчі колектори, гідравлічні розділювачі (гідрострілки), сепаратори шламу та повітря, 3- і 4-ходові клапани, циркуляційні насоси, модулі BOX, система Mega та автоматика керування.',
    'Termojet — Ukrainian manufacturer of quick-assembly systems for boiler rooms since 2002: pump groups, distribution manifolds, hydraulic separators, sludge and air separators, 3- and 4-way valves, circulation pumps, BOX modules, the Mega system and control automation.',
    'Termojet — producător ucrainean de sisteme de montaj rapid pentru centrale termice din 2002: grupuri de pompare, colectoare de distribuție, separatoare hidraulice, separatoare de nămol și de aer, vane cu 3 și 4 căi, pompe de circulație, module BOX, sistemul Mega și automatizare de control.'
  )
  const cats = Object.entries(CATEGORY_META).map(([slug, cm]) => {
    const name = pickL(lang, cm.name, cm.nameEn, cm.nameRo)
    const d = pickL(lang, cm.desc, cm.descEn, cm.descRo)
    return `<li><a href="${base}/catalog/${encodeURIComponent(slug)}">${esc(name)}</a>${d ? ` — ${esc(d)}` : ''}</li>`
  }).join('')
  const stats = pickArr(HOME_STATS, lang).map(([v, l]) => `<li><strong>${esc(v)}</strong> — ${esc(l)}</li>`).join('')
  const advs = pickArr(HOME_ADVANTAGES, lang).map(([t, d]) => `<li><strong>${esc(t)}</strong> — ${esc(d)}</li>`).join('')
  return `<p>${esc(intro)}</p>`
    + `<h2>${esc(pickL(lang, 'Каталог обладнання', 'Equipment catalog', 'Catalog de echipamente'))}</h2><ul>${cats}</ul>`
    + `<h2>${esc(pickL(lang, 'Termojet у цифрах', 'Termojet in numbers', 'Termojet în cifre'))}</h2><ul>${stats}</ul>`
    + `<h2>${esc(pickL(lang, 'Чому обирають Termojet', 'Why choose Termojet', 'De ce să alegeți Termojet'))}</h2><ul>${advs}</ul>`
}

// Про нас: опис + юридичні реквізити + таймлайн «22 роки розвитку».
function buildAboutContent(lang) {
  const intro = lang === 'uk'
    ? PAGE_CONTENT['/about']
    : pickL(
        lang,
        PAGE_CONTENT['/about'],
        '<p>Termojet — Ukrainian manufacturer of boiler room equipment with its own production in Kyiv and a full cycle under one roof: laser cutting, bending, welding, powder coating, thermal insulation and quality control. The company has operated since 2002.</p><p>Termojet products — pump groups, distribution manifolds, hydraulic separators, separators, valves and automation — comply with European standards, are presented at industry exhibitions (including ISH in Frankfurt) and come with an official manufacturer warranty.</p>',
        '<p>Termojet — producător ucrainean de echipamente pentru centrale termice cu producție proprie la Kiev și un ciclu complet sub același acoperiș: tăiere laser, îndoire, sudare, vopsire în câmp electrostatic, izolare termică și control al calității. Compania activează din 2002.</p><p>Produsele Termojet — grupuri de pompare, colectoare de distribuție, separatoare hidraulice, separatoare, vane și automatizare — respectă standardele europene, sunt prezentate la expoziții de profil (inclusiv ISH la Frankfurt) și beneficiază de garanția oficială a producătorului.</p>'
      )
  const legal = pickArr(ABOUT_LEGAL, lang).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')
  const timeline = ABOUT_TIMELINE.map(([y, uk, e, ro]) => `<li><strong>${y}</strong> — ${esc(pickL(lang, uk, e, ro))}</li>`).join('')
  return intro
    + `<h2>${esc(pickL(lang, 'Юридичні реквізити', 'Legal details', 'Detalii juridice'))}</h2><table><tbody>${legal}</tbody></table>`
    + `<h2>${esc(pickL(lang, '22 роки розвитку та зростання', '22 years of growth', '22 de ani de dezvoltare și creștere'))}</h2><ul>${timeline}</ul>`
}

// Список статей блогу (заголовок + анонс + лінк).
function buildBlogListContent(lang) {
  const base = langBase(lang)
  const rows = _db.prepare('SELECT slug, title, excerpt, i18n FROM blog_posts WHERE published = 1 ORDER BY created_at DESC').all()
  if (!rows.length) return ''
  const items = rows.map(r => {
    const loc = pickLang(r, lang)
    const ex = stripHtml(loc.excerpt)
    return `<li><a href="${base}/blog/${encodeURIComponent(r.slug)}">${esc(loc.title)}</a>${ex ? ` — ${esc(ex.slice(0, 180))}` : ''}</li>`
  }).join('')
  return `<h2>${esc(pickL(lang, 'Статті', 'Articles', 'Articole'))} (${rows.length})</h2><ul>${items}</ul>`
}

// Стислий контент для контентних статичних сторінок (про нас / сервіс / доставка тощо).
// Текст самих сторінок живе в i18n (React); тут — коротка точна SEO-версія для raw HTML.
const PAGE_CONTENT = {
  '/about': '<p>Termojet — український виробник обладнання для котелень із власним виробництвом у Києві та повним циклом під одним дахом: лазерне різання, гнуття, зварювання, порошкове фарбування, теплоізоляція та контроль якості. Компанія працює з 2002 року.</p><p>Продукція Termojet — насосні групи, розподільчі колектори, гідравлічні розділювачі, сепаратори, клапани та автоматика — відповідає європейським стандартам, представлена на галузевих виставках (зокрема ISH у Франкфурті) і постачається з офіційною гарантією виробника.</p>',
  '/service': '<p>Termojet забезпечує сервісне обслуговування, інженерну підтримку та офіційну гарантію на все обладнання для котелень. Наші фахівці допомагають із підбором, монтажем і налаштуванням систем опалення.</p><p>Ми надаємо консультації щодо обв’язки котельні, гідравлічних схем та підбору обладнання під конкретний об’єкт — від приватного будинку до промислового об’єкта.</p>',
  '/delivery': '<p>Доставка обладнання Termojet здійснюється по всій Україні — «Новою Поштою» та іншими перевізниками. Доступні оплата при отриманні та оплата за рахунком для юридичних осіб.</p>',
  '/oem': '<p>Termojet пропонує OEM-виробництво обладнання для котелень під приватною торговою маркою: насосні групи, колектори, гідрострілки та інші вузли за вашими вимогами та брендуванням.</p>',
  '/partners': '<p>Termojet запрошує до співпраці дилерів, інсталяторів та проєктні організації. Партнерам — вигідні умови, технічна підтримка та навчання.</p>',
  '/returns': '<p>Умови повернення та обміну обладнання Termojet відповідають законодавству України. Товар можна повернути або обміняти згідно з установленими правилами.</p>',
  '/navchannya': '<p>Termojet проводить навчання та тренінги для монтажників і партнерів: підбір і монтаж насосних груп, колекторів, гідравлічних розділювачів та інших вузлів обв’язки котелень.</p>',
  '/portfolio': '<p>Реалізовані проєкти котелень і систем опалення з обладнанням Termojet: приватні будинки, комерційні та промислові об’єкти по всій Україні.</p>',
}

// FAQ: питання + відповіді (текстом).
function buildFaqContent(lang) {
  const en = lang !== 'uk' // pl/fr/de → en-переклад FAQ (i18n.en) як fallback
  const rows = _db.prepare('SELECT question, answer, i18n FROM faqs ORDER BY sort ASC, created_at ASC').all()
  if (!rows.length) return ''
  return rows.map(r => {
    let q = r.question, a = r.answer
    if (en) { try { const t = JSON.parse(r.i18n || '{}').en; if (t) { q = t.question || q; a = t.answer || a } } catch { /* UA */ } }
    return `<h3>${esc(q)}</h3><p>${esc(stripHtml(a))}</p>`
  }).join('')
}

// ── SSR: справжній серверний рендер React-дерева (backend/ssr.js) ────────────
// Кожна HTML-відповідь проходить через ssrPage: #root отримує готовий HTML
// застосунку, а при будь-якій помилці лишається SSR-lite (#seo-content) як було.
const { createSsr } = require('./ssr')
const ssrPage = createSsr({ port: PORT, peekEurRate })
// Не кидає: будь-яка помилка → сирий html (SSR-lite), щоб необроблений reject
// не поклав процес.
// <html lang> — за мовним префіксом URL (/en/…, /de/…). index.html має жорстке
// lang="uk", і раніше всі мовні версії віддавались як українські.
const LANG_PREFIX_RE = new RegExp(`^/(${ALL_LANGS.filter(lg => lg !== 'uk').join('|')})(?:/|$)`)
function withHtmlLang(req, html) {
  const lang = (req.path.match(LANG_PREFIX_RE) || [])[1] || 'uk'
  return html.replace(/<html lang="[^"]*"/, `<html lang="${lang}"`)
}
function sendPage(req, res, html) {
  html = withHtmlLang(req, html)
  return ssrPage(req, res, html)
    .catch(() => html)
    .then(out => { if (!res.headersSent) res.type('html').send(out) })
}

// ── Товари: UA + EN ───────────────────────────────────────────────────────────
// Спільний хендлер для /catalog/:cat/:slug і /en/catalog/:cat/:slug.
// Хибні slug-и, на які колись посилались описи товарів (переклади з помилкою
// транслітерації) — 301 на справжні, щоб не губити вагу, якщо їх уже проіндексовано.
const PRODUCT_SLUG_ALIASES = {
  // TJ-MU-40А жив на адресі, успадкованій з WP від TJ-MU-10B; нормальний slug — з 16.10.2026
  'zmishuvalnyj-vuzol-dlya-teployi-pidlogy-tj-mu-10b-2': 'zmishuvalnyj-vuzol-dlya-teployi-pidlogy-tj-mu-40a',
  // Вітринну трубу SPY 16×2 приховано 13.11.2026 (is_visible = 0) — 301 на трубу Termojet PE-RT 16×2
  'truba-pidlogova-pe-rt-16x2-spy': 'truba-termojet-pe-rt-16-2-6-bar-70-c-500m',
  // Прибрано з «Акції» 21.11.2026 (is_visible = 0): сепаратори бруду TJ-CD-DN32 і TJ-CD-DN50M → такі самі
  // сепаратори бруду Termojet у «Сепараторах»; повітровідвідники Air Vent (аналогів нема) → категорія «Акція».
  // Значення з «/» на початку — адреса сторінки (не slug товару).
  'separator-brudu-tj-cd-dn32': 'sep-tjt6g32',
  'separator-brudu-tj-cd-dn50m': 'sep-tjt6g50',
  '41015110': '/catalog/rozprodazh',
  '41020110': '/catalog/rozprodazh',
  '41025110': '/catalog/rozprodazh',
  'gidrostrilka-gs-26-v-izolyatsiyi': 'gidrostrilka-gs-26-v-izolyacziyi',
  'k22v-125150-kolektor-v-teploizolyatsiyi-2-vhoru-1-bokovyy-1': 'k22v-125150-kolektor-v-teploizolyatsiyi-2-1-vhoru-staryy-art-sk-211-125-mini',
  'khs22vn-125-kolektor-z-gidrostrilkoyu-v-teploizolyatsiyi-2-vgoru-vniz-1-bokoviy-1': 'khs22vn-125150-kolektor-v-teploizolyatsiyi-1-vhoru-vnyz-1-bokovyy-staryy-art-sk-',
  // моделі K22VN.125(150) Mini в каталозі немає — найближча наявна K22VN.125(200)
  'k22vn-125-kolektor-v-teploizolyatsiyi-2-vgoru-vniz-1-bokovyy-1': 'kolektor-k22vn-125-200',
  'khs31vn-125-kolektor-z-gidrostrilkoyu-v-teploizolyatsiyi-3-vgoru-1-bokoviy-1': 'khs31vn-125-kolektor-v-teploizolyatsiyi-2-vhoru-1-vnyz-staryy-art-sk-393-125',
}

function handleProduct(lang) {
  return async (req, res, next) => {
    try {
      const findRow = slug => _db.prepare(
        'SELECT name, image, images, sku, price, sale_price, currency, in_stock, category_slug, specs, short_desc, description, seo_title, meta_description, i18n FROM products WHERE slug = ? AND is_visible = 1'
      ).get(slug)
      const alias = PRODUCT_SLUG_ALIASES[req.params.slug]
      if (alias && alias.startsWith('/')) return res.redirect(301, `${LANG_PREFIX[lang] || ''}${alias}`)
      const row = findRow(alias || req.params.slug)
      if (!row) return next()
      // Канонічна адреса товару — /catalog/<його категорія>/<slug>. Інша категорія
      // в URL (товар перенесли, напр. TJ-MU у «Змішувальний вузол для теплої підлоги»
      // 02.10.2026) або аліас slug-а → 301, а не дубль сторінки з HTTP 200.
      if (alias || req.params.cat !== row.category_slug) {
        const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : ''
        const to = `${LANG_PREFIX[lang] || ''}/catalog/${encodeURIComponent(row.category_slug)}/${encodeURIComponent(alias || req.params.slug)}${qs}`
        return res.redirect(301, to)
      }
      const loc = pickLang(row, lang)
      let html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
      const title = loc.seo_title || `${loc.name} | Termojet`
      const eurRate = await getEurRate()
      // {price} у meta_description — актуальна ціна товару в грн (за курсом, акційна, якщо є),
      // як на картці; немає ціни — прибираємо разом зі словом перед токеном («Ціна {price},»)
      const priceUah = priceToUah(effPrice(row), row.currency, eurRate)
      const fillPrice = s => (priceUah
        ? s.replace(/\{price\}/g, fmtUahLang(priceUah, lang))
        : s.replace(/\s*\S+\s\{price\}[,.]?/g, ''))
      const desc = fillPrice(loc.meta_description || stripHtml(loc.short_desc) || stripHtml(loc.description) || DEFAULT_TITLE).slice(0, 200)
      const img = absImg(row.image)
      const catEnc = encodeURIComponent(req.params.cat)
      const slugEnc = encodeURIComponent(req.params.slug)
      const logicalPath = `/catalog/${catEnc}/${slugEnc}`
      const url = langBase(lang) + logicalPath
      const bodyText = (stripHtml(loc.description) || stripHtml(loc.short_desc) || desc).slice(0, 600)
      const h1 = loc.name
      const alternates = buildAlternates(logicalPath)
      const jsonLd = [...buildProductJsonLd(row, loc, { url, img, desc, cat: req.params.cat, lang, eurRate }), ...productVideoJsonLd(row, req.params.cat)]
      html = injectMeta(html, { title, desc, url, img, h1, bodyText, alternates, jsonLd })
      // SSR-lite: повний семантичний HTML товару в #seo-content (бачать краулери)
      const related = _db.prepare(
        'SELECT name, slug, price, sale_price, currency FROM products WHERE category_slug = ? AND slug != ? AND is_visible = 1 ORDER BY name LIMIT 4'
      ).all(row.category_slug, req.params.slug)
      const seoBlock = buildProductSeoContent(row, loc, { cat: req.params.cat, lang, eurRate, related })
      html = html.replace('<div id="seo-content"></div>', seoBlock)
      res.setHeader('Cache-Control', 'no-cache')
      return sendPage(req, res, html)
    } catch (e) { return next() }
  }
}

app.get('/catalog/:cat/:slug', handleProduct('uk'))
for (const lg of INTL_LANGS) app.get(`/${lg}/catalog/:cat/:slug`, handleProduct(lg))

// ── Блог: UA + EN ─────────────────────────────────────────────────────────────
function handleBlog(lang) {
  return (req, res, next) => {
    try {
      const row = _db.prepare(
        'SELECT title, excerpt, content, image, published_at, created_at, i18n, seo_title, meta_description FROM blog_posts WHERE slug = ? AND published = 1'
      ).get(req.params.slug)
      if (!row) return next()
      const loc = pickLang(row, lang)
      let html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
      // Власні Meta Title/Description статті (адмінка / i18n) або — заголовок і анонс.
      // pickLang не підставляє українські seo-поля на інших мовах (null → фолбек мовою сторінки).
      const title = loc.seo_title || `${loc.title || row.title} | Termojet`
      const desc = (loc.meta_description || stripHtml(loc.excerpt) || stripHtml(loc.content) || DEFAULT_TITLE).slice(0, 200)
      const img = absImg(row.image)
      const slugEnc = encodeURIComponent(req.params.slug)
      const logicalPath = `/blog/${slugEnc}`
      const url = langBase(lang) + logicalPath
      const bodyText = (stripHtml(loc.excerpt) || stripHtml(loc.content) || desc).slice(0, 600)
      const h1 = loc.title || row.title
      const alternates = buildAlternates(logicalPath)
      const published = row.published_at || row.created_at || undefined
      const article = {
        '@context': 'https://schema.org',
        '@type': 'Article',
        headline: (loc.title || row.title || '').slice(0, 110),
        description: desc,
        image: [img],
        author: { '@type': 'Organization', name: 'Termojet' },
        publisher: { '@type': 'Organization', name: 'Termojet', logo: { '@type': 'ImageObject', url: `${SITE}/logo-white.png` } },
        datePublished: published,
        dateModified: published,
        mainEntityOfPage: url,
      }
      html = injectMeta(html, { title, desc, url, img, ogType: 'article', h1, bodyText, alternates, jsonLd: [article, ...blogVideoJsonLd(loc.content || row.content), ORG_SCHEMA] })
      // SSR-lite: заголовок + текст статті в #seo-content (рядок відео → посилання на YouTube)
      const bodyHtml = loc.content
        ? String(loc.content).replace(BLOG_VIDEO_RE, (m, t, id) => `<p><a href="https://www.youtube.com/watch?v=${id}">${esc(t || 'YouTube')}</a></p>`)
        : `<p>${esc(desc)}</p>`
      html = html.replace('<div id="seo-content"></div>', buildPageSeoContent({ lang, h1, bodyHtml }))
      res.setHeader('Cache-Control', 'no-cache')
      return sendPage(req, res, html)
    } catch (e) { return next() }
  }
}

app.get('/blog/:slug', handleBlog('uk'))
for (const lg of INTL_LANGS) app.get(`/${lg}/blog/:slug`, handleBlog(lg))

// Картинка для прев'ю в месенджерах/соцмережах (og:image) — права частина банера
// категорії з обладнанням, 1200×630 JPG (public/og/category-<slug>.jpg; згенеровано з
// public/banner-<slug>.*). Нема файлу (напр. «Акція») → загальна картинка сайту.
const CATEGORY_OG = new Map()
function categoryOgImg(slug) {
  if (!CATEGORY_OG.has(slug)) {
    const rel = `/og/category-${slug}.jpg`
    CATEGORY_OG.set(slug, fs.existsSync(path.join(DIST, rel)) ? SITE + rel : undefined)
  }
  return CATEGORY_OG.get(slug)
}

// ── Категорії: UA + EN/PL/FR/DE ───────────────────────────────────────────────
// Назви категорій мають uk+en; для pl/fr/de — англійський fallback (en-мітки).
function handleCategory(lang) {
  return async (req, res, next) => {
    const cm = CATEGORY_META[req.params.cat]
    if (!cm) return next()
    try {
      let html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
      const intl = lang !== 'uk'
      const base = langBase(lang)
      const catEnc = encodeURIComponent(req.params.cat)
      const logicalPath = `/catalog/${catEnc}`
      const url = base + logicalPath
      const alternates = buildAlternates(logicalPath)
      const cName = pickL(lang, cm.name, cm.nameEn, cm.nameRo)
      const cDesc = pickL(lang, cm.desc, cm.descEn, cm.descRo)
      // ціна «від …» у title / FAQ шаблону — курс має бути в кеші вже до injectMeta
      if (CATEGORY_LANDING[req.params.cat]) await getEurRate().catch(() => {})
      if (intl) {
        // Обгортка title/desc/breadcrumb: ro отримує румунську, решта не-uk — англійську.
        const wrap = lang === 'ro' ? 'echipamente pentru centrale termice' : 'boiler room equipment'
        const lcfg = landingCfg(req.params.cat, lang)
        let title = landingTitle(req.params.cat, lang, lcfg) || `${cName} | Termojet`
        if (title.length < 35) title = padCategoryTitle(cName, wrap)
        const descTail = lang === 'ro'
          ? 'Termojet — producător din 2002, livrare în toată Ucraina.'
          : 'Termojet — manufacturer since 2002, delivery across Ukraine.'
        const desc = (landingDescription(req.params.cat, lang, lcfg) || `${cDesc}. ${descTail}`).slice(0, 200)
        const jsonLd = [buildBreadcrumb([
          { name: lang === 'ro' ? 'Acasă' : 'Home', url: base },
          { name: 'Catalog', url: `${base}/catalog` },
          ...categoryCrumbs(req.params.cat, lang),
        ]), ...landingJsonLd(req.params.cat, lang, { url, name: cName, products: landingProductsFor(req.params.cat), eurRate: peekEurRate() }), ORG_SCHEMA]
        html = injectMeta(html, { title, desc, url, img: categoryOgImg(req.params.cat), h1: lcfg?.h1 || cName, bodyText: cDesc, alternates, jsonLd })
      } else {
        const lcfg = landingCfg(req.params.cat, lang)
        let title = landingTitle(req.params.cat, lang, lcfg) || cm.metaTitle || `${cName} | Termojet`
        if (title.length < 35) title = padCategoryTitle(cName, 'обладнання для котелень')
        const desc = (landingDescription(req.params.cat, lang, lcfg) || cm.metaDesc || `${cDesc}. Termojet — власне виробництво з 2002 року, доставка по Україні.`).slice(0, 200)
        const jsonLd = [buildBreadcrumb([
          { name: 'Головна', url: base },
          { name: 'Каталог', url: `${base}/catalog` },
          ...categoryCrumbs(req.params.cat, lang),
        ]), ...landingJsonLd(req.params.cat, lang, { url, name: cName, products: landingProductsFor(req.params.cat), eurRate: peekEurRate() }), ORG_SCHEMA]
        html = injectMeta(html, { title, desc, url, img: categoryOgImg(req.params.cat), h1: lcfg?.h1 || cm.h1 || cName, bodyText: cDesc, alternates, jsonLd })
      }
      // SSR-lite: сітка товарів категорії в #seo-content
      const products = _db.prepare(
        'SELECT name, slug, price, sale_price, currency FROM products WHERE category_slug = ? AND is_visible = 1 ORDER BY name'
      ).all(req.params.cat)
      const eurRate = await getEurRate()
      html = html.replace('<div id="seo-content"></div>', buildCategorySeoContent(cm, { cat: req.params.cat, lang, products, eurRate }))
      res.setHeader('Cache-Control', 'no-cache')
      return sendPage(req, res, html)
    } catch (e) { return next() }
  }
}

app.get('/catalog/:cat', handleCategory('uk'))
for (const lg of INTL_LANGS) app.get(`/${lg}/catalog/:cat`, handleCategory(lg))

// Білий список реальних SPA-роутів (мовний префікс /en /pl /fr /de вже стрипнуто).
// Усе, що НЕ тут і не валідний товар/категорія/стаття — віддаємо HTTP 404, щоб
// прибрати «soft 404»: раніше catch-all був чорним списком (лише WP-патерни → 404),
// тому будь-який неіснуючий URL (/catalog/фейк, /catalog/mega/фейк, /випадкове)
// віддавав 200 + SPA-заглушку, і Google індексував порожні сторінки.
const KNOWN_ROUTES = new Set([
  '/', '/catalog', '/blog', '/faq', '/about', '/service', '/delivery',
  '/oem', '/partners', '/returns', '/navchannya', '/portfolio', '/contacts',
  '/files', '/reviews', '/privacy', '/terms', '/cart', '/dealers', '/support',
  '/prays',
  '/training', '/warranty',
])
// Роути, які віддаємо з noindex: реальні сторінки застосунку, але для пошуку
// цінності не мають (кошик — персональний і порожній для краулера). У sitemap їх
// нема, проте вони лишались індексованими: HTTP 200 + `robots: index, follow`.
const NOINDEX_ROUTES = new Set(['/cart'])

function isKnownRoute(p) {
  if (KNOWN_ROUTES.has(p)) return true
  if (p === '/admin' || p.startsWith('/admin/')) return true
  let m = p.match(/^\/catalog\/([^/]+)$/)
  if (m) return !!CATEGORY_META[decodeURIComponent(m[1])]
  m = p.match(/^\/catalog\/[^/]+\/([^/]+)$/)
  // fail-open (return true) на помилці БД — краще показати сторінку, ніж хибно 404-ити реальний товар
  if (m) { try { return !!_db.prepare('SELECT 1 FROM products WHERE slug = ? AND is_visible = 1').get(decodeURIComponent(m[1])) } catch { return true } }
  m = p.match(/^\/blog\/([^/]+)$/)
  if (m) { try { return !!_db.prepare('SELECT 1 FROM blog_posts WHERE slug = ? AND published = 1').get(decodeURIComponent(m[1])) } catch { return true } }
  return false
}

// ── Catch-all: статичні сторінки + SPA fallback ───────────────────────────────
app.get('*', (req, res) => {
  // Нормалізуємо шлях + визначаємо мову: /en|fr|de|ro/about → /about + lang (див. INTL_LANGS).
  const rawPath = req.path.replace(/\/+$/, '') || '/'
  let lookupPath = rawPath, lang = 'uk'
  const langMatch = rawPath.match(new RegExp(`^/(${INTL_LANGS.join('|')})(/.*|)$`))
  if (langMatch) { lang = langMatch[1]; lookupPath = langMatch[2] || '/' }
  const intl = lang !== 'uk'

  // Статичні сторінки з унікальними метаданими + self-canonical + hreflang (5 мов).
  // pl/fr/de беруть англійські title/desc як fallback (STATIC_META_EN); ro має власні (STATIC_META_RO).
  const sm = STATIC_META[lookupPath]
  const meta = intl ? ((lang === 'ro' && STATIC_META_RO[lookupPath]) || STATIC_META_EN[lookupPath] || sm) : sm
  if (sm) {
    try {
      let html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
      const url = langBase(lang) + (lookupPath === '/' ? '' : lookupPath)
      const alternates = buildAlternates(lookupPath)
      const jsonLd = [ORG_SCHEMA]
      if (lookupPath === '/faq') { const faq = buildFaqSchema(lang); if (faq) jsonLd.unshift(faq) }
      // «Про нас»: блок «Наш YouTube-канал» (AboutPage → YT_VIDEOS)
      if (lookupPath === '/about') for (const id of ['joBhzJgfT5M', 'J1lAZ6wardI']) if (VIDEO_META.has(id)) jsonLd.unshift(videoObject(VIDEO_META.get(id)))
      html = injectMeta(html, { title: meta.title, desc: meta.desc, url, img: meta.img || (lookupPath === '/catalog' ? categoryOgImg('catalog') : undefined), alternates, jsonLd })
      // SSR-lite: H1 + контент сторінки + nav у #seo-content.
      // Дата-керовані сторінки (головна/блог/FAQ) наповнюємо реальним контентом.
      const lg = lang
      const h1 = (meta.title || '').replace(/\s*[|–—-]\s*Termojet\s*$/i, '').trim() || 'Termojet'
      let bodyHtml = `<p>${esc(meta.desc)}</p>`
      if (lookupPath === '/') bodyHtml += buildHomeContent(lg)
      else if (lookupPath === '/about') bodyHtml += buildAboutContent(lg)
      else if (lookupPath === '/blog') bodyHtml += buildBlogListContent(lg)
      else if (lookupPath === '/faq') bodyHtml += buildFaqContent(lg)
      else if (PAGE_CONTENT[lookupPath]) bodyHtml += PAGE_CONTENT[lookupPath]
      html = html.replace('<div id="seo-content"></div>', buildPageSeoContent({ lang: lg, h1, bodyHtml }))
      res.setHeader('Cache-Control', 'no-cache')
      return sendPage(req, res, html)
    } catch (e) { /* fall through */ }
  }


  // Неіснуючі службові файли не маскуємо SPA-заглушкою (інакше /sitemap_index.xml,
  // robots тощо віддавали б HTML і ламали валідацію). Реальні файли вже віддав express.static.
  if (/\.(xml|txt|json|map|ico)$/i.test(req.path)) {
    return res.status(404).type('text/plain').send('Not found')
  }
  // Старі WordPress-URL (лишились в індексі Google) → SPA-шелл, але з HTTP 404:
  // користувач бачить клієнтську сторінку 404, а Google коректно деіндексує (не
  // «soft 404»). Патерни однозначні й НЕ перетинаються з реальними роутами
  // (реальні товари — /catalog/:cat/:slug, а не /product/…).
  const DEAD_WP = /(^|\/)(product|product-category|author|feed|sample-page|comments|wp-json|xmlrpc\.php)(\/|$)|^\/ru(\/|$)/i
  // Білий список: lookupPath (уже без мовного префікса) перевіряємо на реальний роут.
  // 404 якщо: старий WP-URL АБО шлях не відповідає жодному валідному роуту/товару.
  const statusCode = (DEAD_WP.test(req.path) || !isKnownRoute(lookupPath)) ? 404 : 200

  // SPA fallback для роутів поза STATIC_META (/cart, глибокі шляхи…).
  // Інжектимо принаймні Organization, щоб мікророзмітка Organization була на КОЖНІЙ
  // сторінці (унікальні індексовані сторінки мають власний запис у STATIC_META вище
  // з title/desc/canonical). canonical/title лишаємо дефолтними з index.html.
  res.setHeader('Cache-Control', 'no-cache')
  res.status(statusCode)
  try {
    let html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
      .replace('</head>', `    ${jsonLdScripts([ORG_SCHEMA])}\n  </head>`)
    if (NOINDEX_ROUTES.has(lookupPath)) {
      // Службові сторінки без пошукової цінності. Разом із noindex ОБОВʼЯЗКОВО
      // ставимо self-canonical: дефолтний canonical з index.html вказує на головну,
      // а noindex у парі з canonical на ІНШУ сторінку — конфліктні сигнали, і Google
      // може перенести noindex на канонічну ціль (тобто на головну).
      const selfUrl = langBase(lang) + lookupPath
      html = html
        .replace(/<meta name="robots" content="[^"]*"\s*\/?>/, '<meta name="robots" content="noindex, follow" />')
        .replace(/<link rel="canonical" href="[^"]*"\s*\/?>/, `<link rel="canonical" href="${esc(selfUrl)}" />`)
    }
    return sendPage(req, res, html)
  } catch (e) {
    return res.sendFile(path.join(DIST, 'index.html'))
  }
})

// FIX 7 — global error handler: log server-side, never leak stack traces to client
// Must be defined after all routes and before app.listen
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err)
  res.status(err.status || 500).json({ error: 'Internal error' })
})

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Termojet server running on port ${PORT}`)
})
