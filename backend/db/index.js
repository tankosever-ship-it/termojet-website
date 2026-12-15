const Database = require('better-sqlite3')
const path = require('path')
const fs = require('fs')

const DB_PATH = process.env.TERMOJET_DB || path.join(__dirname, '..', 'data', 'termojet.db')

const db = new Database(DB_PATH)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

function setup() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id          TEXT PRIMARY KEY,
      wp_id       INTEGER,
      name        TEXT NOT NULL,
      slug        TEXT UNIQUE NOT NULL,
      sku         TEXT,
      price       REAL,
      currency    TEXT DEFAULT 'UAH',
      category_slug TEXT,
      subcategory TEXT,
      image       TEXT,
      images      TEXT DEFAULT '[]',
      short_desc  TEXT DEFAULT '',
      description TEXT DEFAULT '',
      seo_title   TEXT DEFAULT '',
      meta_description TEXT DEFAULT '',
      specs       TEXT DEFAULT '{}',
      features    TEXT DEFAULT '[]',
      in_stock    INTEGER DEFAULT 1,
      is_visible  INTEGER DEFAULT 1,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS orders (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      items       TEXT NOT NULL,
      total       REAL,
      name        TEXT,
      phone       TEXT,
      email       TEXT,
      address     TEXT,
      comment     TEXT,
      status      TEXT DEFAULT 'new',
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS consultations (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT,
      phone       TEXT,
      email       TEXT,
      message     TEXT,
      status      TEXT DEFAULT 'new',
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS dealers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      company     TEXT,
      name        TEXT,
      phone       TEXT,
      email       TEXT,
      city        TEXT,
      message     TEXT,
      status      TEXT DEFAULT 'new',
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS blog_posts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      slug        TEXT UNIQUE NOT NULL,
      title       TEXT NOT NULL,
      excerpt     TEXT DEFAULT '',
      content     TEXT DEFAULT '',
      image       TEXT DEFAULT '',
      tags        TEXT DEFAULT '[]',
      published   INTEGER DEFAULT 0,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS portfolio (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      title       TEXT NOT NULL,
      location    TEXT,
      year        INTEGER,
      power       TEXT,
      type        TEXT DEFAULT '',
      description TEXT DEFAULT '',
      images      TEXT DEFAULT '[]',
      links       TEXT DEFAULT '[]',
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT,
      company     TEXT,
      rating      INTEGER DEFAULT 5,
      text        TEXT,
      published   INTEGER DEFAULT 1,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    -- Відгуки НА КОНКРЕТНИЙ ТОВАР (окремо від загальних reviews вище).
    -- published=0 за замовчуванням: публічні відгуки йдуть на модерацію в адмінку.
    -- product_* — знімок товару, щоб адмінка показувала «до якого товару» без join.
    CREATE TABLE IF NOT EXISTS product_reviews (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id    TEXT,
      product_name  TEXT,
      product_slug  TEXT,
      category_slug TEXT,
      name          TEXT,
      rating        INTEGER DEFAULT 5,
      text          TEXT,
      photo         TEXT DEFAULT '',
      published     INTEGER DEFAULT 0,
      created_at    TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS files (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL,
      filename    TEXT NOT NULL,
      category    TEXT DEFAULT '',
      size        TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS subscribers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      email       TEXT NOT NULL UNIQUE,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS faqs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      question    TEXT NOT NULL,
      answer      TEXT DEFAULT '',
      sort        INTEGER DEFAULT 0,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS banners (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      title       TEXT NOT NULL,
      subtitle    TEXT DEFAULT '',
      image       TEXT DEFAULT '',
      link        TEXT DEFAULT '',
      active      INTEGER DEFAULT 1,
      sort        INTEGER DEFAULT 0,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS promos (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      title       TEXT NOT NULL,
      description TEXT DEFAULT '',
      discount    TEXT DEFAULT '',
      image       TEXT DEFAULT '',
      active      INTEGER DEFAULT 1,
      sort        INTEGER DEFAULT 0,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS clients (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL,
      logo        TEXT DEFAULT '',
      url         TEXT DEFAULT '',
      sort        INTEGER DEFAULT 0,
      created_at  TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key         TEXT PRIMARY KEY,
      value       TEXT
    );
  `)

  // default settings
  const insertSetting = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`)
  insertSetting.run('phone', '+380 (50) 450 64 24')
  insertSetting.run('email', 'termojet@sofievka.kiev.ua')
  insertSetting.run('address', 'м. Київ, вул. Виробнича, 1')
  insertSetting.run('workHours', 'Пн-Пт 9:00–18:00')
  insertSetting.run('telegram', '')
  insertSetting.run('adminPassword', 'termojet2024')

  // ── Міграції ──
  // UTM-трекінг для замовлень, консультацій та дилерів
  try { db.exec(`ALTER TABLE orders ADD COLUMN utm TEXT DEFAULT '{}'`) } catch (e) { /* існує */ }
  try { db.exec(`ALTER TABLE consultations ADD COLUMN utm TEXT DEFAULT '{}'`) } catch (e) { /* існує */ }
  try { db.exec(`ALTER TABLE dealers ADD COLUMN utm TEXT DEFAULT '{}'`) } catch (e) { /* існує */ }
  // Фото у відгуках (для відгуків клієнтів з фото)
  try { db.exec(`ALTER TABLE reviews ADD COLUMN photo TEXT DEFAULT ''`) } catch (e) { /* колонка вже існує */ }
  // Блог: категорія та дата публікації (форма адмінки їх збирає)
  try { db.exec(`ALTER TABLE blog_posts ADD COLUMN category TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  try { db.exec(`ALTER TABLE blog_posts ADD COLUMN published_at TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  // Блог: власні Meta Title / Description (порожні → title + «| Termojet» і анонс)
  try { db.exec(`ALTER TABLE blog_posts ADD COLUMN seo_title TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  try { db.exec(`ALTER TABLE blog_posts ADD COLUMN meta_description TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  // Акційна ціна товару (0 = без акції)
  try { db.exec(`ALTER TABLE products ADD COLUMN sale_price REAL DEFAULT 0`) } catch (e) { /* існує */ }
  // Спосіб оплати замовлення
  try { db.exec(`ALTER TABLE orders ADD COLUMN payment TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  // Нова Пошта (Етап 1): місто + відділення
  try { db.exec(`ALTER TABLE orders ADD COLUMN np_city TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  try { db.exec(`ALTER TABLE orders ADD COLUMN np_city_ref TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  try { db.exec(`ALTER TABLE orders ADD COLUMN np_warehouse TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  try { db.exec(`ALTER TABLE orders ADD COLUMN np_warehouse_ref TEXT DEFAULT ''`) } catch (e) { /* існує */ }
  // Оновити стару адресу-заглушку на реальну (Київ)
  db.prepare(`UPDATE settings SET value=? WHERE key='address' AND value='м. Київ, вул. Виробнича, 1'`)
    .run('Софіївська Борщагівка, вул. Київська 3')
  // Оновити старий телефон-заглушку на актуальний
  db.prepare(`UPDATE settings SET value=? WHERE key='phone' AND value='+380 50 718 91 65'`)
    .run('+380 (50) 450 64 24')
}

function seedProducts() {
  const count = db.prepare('SELECT COUNT(*) as c FROM products').get().c
  if (count > 0) return

  const seedPath = path.join(__dirname, '..', 'seed-products.json')
  if (!fs.existsSync(seedPath)) {
    console.warn('seed-products.json not found, skipping product seed')
    return
  }

  const products = JSON.parse(fs.readFileSync(seedPath, 'utf8'))
  const insert = db.prepare(`
    INSERT OR IGNORE INTO products
      (id, wp_id, name, slug, sku, price, currency, category_slug, subcategory,
       image, images, short_desc, description, seo_title, meta_description, specs, features, in_stock)
    VALUES
      (@id, @wp_id, @name, @slug, @sku, @price, @currency, @category_slug, @subcategory,
       @image, @images, @short_desc, @description, @seo_title, @meta_description, @specs, @features, @in_stock)
  `)

  const seedAll = db.transaction((rows) => {
    for (const p of rows) {
      insert.run({
        id:            p.id || `p_${Date.now()}_${Math.random()}`,
        wp_id:         p.wpId || null,
        name:          p.name || '',
        slug:          p.slug || '',
        sku:           p.sku || '',
        price:         parseFloat(p.price) || 0,
        currency:      p.currency || 'UAH',
        category_slug: p.categorySlug || '',
        subcategory:   p.subcategory || '',
        image:         p.image || '',
        images:        JSON.stringify(p.images || []),
        short_desc:    p.shortDesc || '',
        description:   p.description || '',
        seo_title:     p.seoTitle || '',
        meta_description: p.metaDescription || '',
        specs:         JSON.stringify(p.specs || {}),
        features:      JSON.stringify(p.features || []),
        in_stock:      p.inStock !== false ? 1 : 0,
      })
    }
  })

  seedAll(products)
  console.log(`Seeded ${products.length} products into SQLite`)
}

// Міграція: для вже засіяної живої БД додати колонку currency і заповнити з seed.
// Ідемпотентно — виконується щостарту (CREATE TABLE IF NOT EXISTS не додає колонок).
//
// ⚠️ ЛИШЕ ПОРОЖНІ ПОЛЯ — той самий урок, що й у migrateSeo() нижче. Раніше цей
// UPDATE був безумовний («seed — джерело істини, самовиправляється щостарту»),
// тобто кожен рестарт відкочував валюту товару до seed-значення. Ціна при цьому
// НЕ відкочувалась (її не чіпає жодна міграція), і пара price+currency
// розʼїжджалась: товар із ціною 73 000 грн отримував currency='EUR' і сторінка
// показувала 73 000 × курс = 3.87 млн грн.
// Реальний випадок 04.09.2026: тимчасові гривневі ціни на два насоси (переведені
// на currency='UAH') пережили запис у БД, але перший же `docker compose up --build`
// повернув їм 'EUR'. Так само мовчки гинула б будь-яка зміна валюти через адмінку.
// Backfill за задумом ЗАПОВНЮЄ порожнє, а не перезаписує живе.
function migrateCurrency() {
  const cols = db.prepare('PRAGMA table_info(products)').all().map(c => c.name)
  if (!cols.includes('currency')) {
    // без DEFAULT — інакше всі наявні рядки одразу стануть 'UAH' і backfill їх не зачепить
    db.exec('ALTER TABLE products ADD COLUMN currency TEXT')
  }
  const seedPath = path.join(__dirname, '..', 'seed-products.json')
  if (fs.existsSync(seedPath)) {
    const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'))
    const upd = db.prepare("UPDATE products SET currency = ? WHERE id = ? AND COALESCE(TRIM(currency), '') = ''")
    let filled = 0
    const tx = db.transaction(rows => { for (const p of rows) filled += upd.run(p.currency || 'UAH', p.id).changes })
    tx(seed)
    if (filled) console.log(`migrateCurrency: заповнено валюту в ${filled} товарах (були порожні)`)
  }
  // будь-що без валюти → 'UAH' (за замовчуванням)
  db.prepare("UPDATE products SET currency = 'UAH' WHERE currency IS NULL OR currency = ''").run()
}

// Міграція: додати колонки seo_title / meta_description у вже засіяну БД + backfill із seed.
//
// ⚠️ ЛИШЕ ПОРОЖНІ ПОЛЯ. Раніше цей UPDATE був безумовний і виконувався ЩОСТАРТУ
// контейнера, тобто кожен `docker compose up --build` мовчки відкочував
// seo_title/meta_description до значень seed-products.json. Наслідки:
//   • правки SEO-полів через АДМІНКУ жили до першого ж деплою;
//   • дедуп title (кол. `seo-fix-titles.cjs` і `fix-seo-titles-2026-09.cjs`)
//     доводилось ганяти після кожного деплою — саме про це попередження в
//     DEPLOY.md «ре-імпорт стирає ці зміни»; насправді стирав не ре-імпорт,
//     а звичайний рестарт.
// Виявлено 03.09.2026: після 8 деплоїв поспіль на проді знову були 5 пар
// однакових title і 9 обірваних заголовків — рівно ті, що виправляли напередодні,
// і рівно в українській колонці (i18n-мови лишились цілі, бо їх seed не чіпає).
// Backfill за назвою й задумом має ЗАПОВНЮВАТИ порожнє, а не перезаписувати живе.
function migrateSeo() {
  const cols = db.prepare('PRAGMA table_info(products)').all().map(c => c.name)
  if (!cols.includes('seo_title')) db.exec("ALTER TABLE products ADD COLUMN seo_title TEXT DEFAULT ''")
  if (!cols.includes('meta_description')) db.exec("ALTER TABLE products ADD COLUMN meta_description TEXT DEFAULT ''")
  const seedPath = path.join(__dirname, '..', 'seed-products.json')
  if (fs.existsSync(seedPath)) {
    const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'))
    const updTitle = db.prepare("UPDATE products SET seo_title = ? WHERE slug = ? AND COALESCE(TRIM(seo_title), '') = ''")
    const updDesc = db.prepare("UPDATE products SET meta_description = ? WHERE slug = ? AND COALESCE(TRIM(meta_description), '') = ''")
    let t0 = 0, d0 = 0
    const tx = db.transaction(rows => {
      for (const p of rows) {
        const t = p.seoTitle || '', m = p.metaDescription || ''
        if (t) t0 += updTitle.run(t, p.slug).changes
        if (m) d0 += updDesc.run(m, p.slug).changes
      }
    })
    tx(seed)
    if (t0 || d0) console.log(`migrateSeo: заповнено порожніх seo_title=${t0}, meta_description=${d0}`)
  }
}

// Міграція: привести specs.Артикул до значення sku (sku — джерело істини).
// Ідемпотентно, виконується щостарту й самовиправляється; інших полів specs не чіпає.
function migrateSpecsArticle() {
  const rows = db.prepare('SELECT id, sku, specs FROM products').all()
  const upd = db.prepare('UPDATE products SET specs = ? WHERE id = ?')
  let fixed = 0
  const tx = db.transaction(list => {
    for (const r of list) {
      if (!r.sku || !r.specs) continue
      let specs
      try { specs = JSON.parse(r.specs) } catch { continue }
      if (!specs || typeof specs !== 'object') continue
      if (specs['Артикул'] !== undefined && specs['Артикул'] !== r.sku) {
        specs['Артикул'] = r.sku
        upd.run(JSON.stringify(specs), r.id)
        fixed++
      }
    }
  })
  tx(rows)
  if (fixed) console.log(`Synced specs.Артикул = sku for ${fixed} products`)
}

// Засіяти статичні пости блогу в порожню БД (щоб ними можна було керувати в адмінці)
function seedBlog() {
  const count = db.prepare('SELECT COUNT(*) as c FROM blog_posts').get().c
  if (count > 0) return
  const seedPath = path.join(__dirname, '..', 'seed-blog.json')
  if (!fs.existsSync(seedPath)) return
  const posts = JSON.parse(fs.readFileSync(seedPath, 'utf8'))
  const insert = db.prepare(`
    INSERT OR IGNORE INTO blog_posts (slug, title, excerpt, content, image, tags, published, category, published_at)
    VALUES (@slug, @title, @excerpt, @content, @image, '[]', @published, @category, @published_at)
  `)
  const tx = db.transaction(rows => { for (const p of rows) insert.run(p) })
  tx(posts)
  console.log(`Seeded ${posts.length} blog posts into SQLite`)
}

// Міграція: додати JSON-колонку i18n для перекладів контенту (EN/PL/FR/DE).
// i18n = { "en": { name, short_desc, description, specs, ... }, "pl": {...}, ... }
// UA лишається канонічним у наявних колонках; i18n зберігає лише переклади + _srcHash.
// Ідемпотентно — додає колонку лише якщо її ще немає.
function migrateI18n() {
  const tables = ['products', 'blog_posts', 'portfolio', 'reviews', 'faqs']
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name)
    if (!cols.includes('i18n')) {
      db.exec(`ALTER TABLE ${t} ADD COLUMN i18n TEXT DEFAULT '{}'`)
      console.log(`Added i18n column to ${t}`)
    }
  }
}

// Міграція: колонки type / links у вже засіяну таблицю portfolio (ідемпотентно).
function migratePortfolioCols() {
  const cols = db.prepare('PRAGMA table_info(portfolio)').all().map(c => c.name)
  if (!cols.includes('type')) {
    db.exec("ALTER TABLE portfolio ADD COLUMN type TEXT DEFAULT ''")
    console.log('Added type column to portfolio')
  }
  if (!cols.includes('links')) {
    db.exec("ALTER TABLE portfolio ADD COLUMN links TEXT DEFAULT '[]'")
    console.log('Added links column to portfolio')
  }
}

// Засіяти реалізовані об'єкти у ПОРОЖНЮ таблицю portfolio (щоб керувати в адмінці).
// Джерело — backend/seed-portfolio.json (згенеровано з src/data/portfolio.js).
// Ідемпотентно: сіє лише коли записів немає — тож зникнення даних більше не залишить
// сторінку порожньою (наступний старт відновить), а адмінські правки не перезатираються.
function seedPortfolio() {
  const count = db.prepare('SELECT COUNT(*) as c FROM portfolio').get().c
  if (count > 0) return
  const seedPath = path.join(__dirname, '..', 'seed-portfolio.json')
  if (!fs.existsSync(seedPath)) return
  const rows = JSON.parse(fs.readFileSync(seedPath, 'utf8'))
  const insert = db.prepare(`
    INSERT INTO portfolio (title, location, year, power, type, description, images, links, i18n)
    VALUES (@title, @location, @year, @power, @type, @description, @images, @links, @i18n)
  `)
  const tx = db.transaction(list => {
    for (const p of list) insert.run({
      title: p.title,
      location: p.location || '',
      year: p.year ?? null,
      power: p.power || '',
      type: p.type || '',
      description: p.description || '',
      images: JSON.stringify(p.images || []),
      links: JSON.stringify(p.links || []),
      i18n: JSON.stringify(p.i18n || {}),
    })
  })
  tx(rows)
  console.log(`Seeded ${rows.length} portfolio projects into SQLite`)
}

setup()
seedProducts()
seedBlog()
migrateCurrency()
migrateSeo()
migrateSpecsArticle()
migrateI18n()
migratePortfolioCols()
seedPortfolio()
setupTelegramAttribution()

// Атрибуція звернень у Telegram-чаті (TELEGRAM-ATTRIBUTION-TZ.md).
// tg_clicks — одне натискання кнопки Telegram на сайті (токен для ?start=…);
// tg_leads  — одне звернення в боті (створюється на /start, lead_at — перша змістовна дія);
// tg_updates — ідемпотентність: подія бота з тим самим update_id обробляється один раз.
function setupTelegramAttribution() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tg_clicks (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      token         TEXT NOT NULL UNIQUE,
      created_at    TEXT NOT NULL,
      expires_at    TEXT NOT NULL,
      lang          TEXT DEFAULT '',
      placement     TEXT DEFAULT '',
      page_url      TEXT DEFAULT '',
      landing_url   TEXT DEFAULT '',
      referrer      TEXT DEFAULT '',
      utm           TEXT DEFAULT '{}',
      ad_ids        TEXT DEFAULT '{}',
      first_touch   TEXT DEFAULT '{}',
      last_touch    TEXT DEFAULT '{}',
      ga_client_id  TEXT DEFAULT '',
      ga_session_id TEXT DEFAULT '',
      event_id      TEXT DEFAULT '',
      user_agent    TEXT DEFAULT '',
      used_by_tg_id TEXT DEFAULT '',
      used_at       TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS tg_leads (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      click_id           INTEGER,
      attribution_status TEXT NOT NULL,
      tg_user_id         TEXT NOT NULL,
      tg_name            TEXT DEFAULT '',
      tg_username        TEXT DEFAULT '',
      phone              TEXT DEFAULT '',
      start_at           TEXT NOT NULL,
      lead_at            TEXT DEFAULT '',
      first_msg_type     TEXT DEFAULT '',
      service            TEXT DEFAULT '',
      status             TEXT DEFAULT 'new',
      ga_start_sent      INTEGER DEFAULT 0,
      ga_lead_sent       INTEGER DEFAULT 0,
      crm_synced_at      TEXT DEFAULT '',
      crm_error          TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_tg_leads_user ON tg_leads (tg_user_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_leads_click ON tg_leads (click_id) WHERE click_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS tg_updates (
      update_key  TEXT PRIMARY KEY,
      created_at  TEXT NOT NULL
    );
  `)
  // Сайт звернення: спільний бот обслуговує termojet і tjheatpump (15.12.2026)
  for (const t of ['tg_clicks', 'tg_leads']) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name)
    if (!cols.includes('site')) db.exec(`ALTER TABLE ${t} ADD COLUMN site TEXT NOT NULL DEFAULT 'termojet'`)
  }
}

module.exports = db
