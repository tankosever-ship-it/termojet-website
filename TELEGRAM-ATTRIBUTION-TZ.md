# ТЗ: відстеження джерела звернень у Telegram-чаті — termojet.com.ua

Адаптація загального ТЗ «Передавання рекламних міток до Telegram-бота» під інфраструктуру Termojet.
Мета: для кожного звернення в Telegram-чаті (@termojet_ua_bot) знати, з якої реклами / сторінки сайту прийшов клієнт, і бачити воронку `telegram_click → telegram_start → telegram_lead` у GA4.

---

## 0. Що вже є (не робимо заново)

| Пункт загального ТЗ | Стан у Termojet |
|---|---|
| Окремий бот через @BotFather | **Не потрібен.** Є спільний бот `@termojet_ua_bot` (обслуговує termojet + tjheatpump). Сайт клієнта розрізняється deep-link параметром `?start=termojet` / `?start=tjheatpump`. |
| Серверна частина бота, HTTPS webhook | Є: `tjheatpump/server-php/tg-webhook.php` (Hetzner, tjheatpump VPS). Меню послуг, збір номера (`request_contact`), чат лише після номера. |
| Група менеджерів | Є: група «Termojet Sales», forum-топіки. Кожен клієнт = окремий топік (🔵 Termojet / 🟠 TJ). Заявки з форм і дзвінки — у топік 🔵 169. |
| Відповідь клієнту через бота | **Є.** Менеджер пише в топік клієнта → бот пересилає клієнту (`copyMessage`, будь-які файли), помилки доставки видно в топіку. |
| Збір UTM на сайті | Частково: `src/utils/utm.js` — 5 utm-міток у `sessionStorage`; передаються з формами замовлення/консультації/партнерства в БД, CRM і ТГ. |
| CRM | Є власна CRM `crm.tjheatpump.com.ua/api/leads` (`backend/crm.js`), сюди вже йдуть ліди з форм і дзвінків. Google Таблиця не потрібна. |
| Таблиця лідів за UTM | Є `/admin/utm` (orders + consultations + dealers). |
| GA4 | Через GTM `GTM-P9DW9P6D`, події йдуть у `dataLayer` (`src/utils/analytics.js`). |

**Чого бракує** — саме того, що дає це ТЗ: зараз у всіх кнопках статичне `?start=termojet`, тому бот знає лише «клієнт із termojet», але не з якої реклами/сторінки.

---

## 1. Обсяг робіт

1. **Сайт:** розширити збір рекламних параметрів (`utm.js`) + first/last touch.
2. **Сайт:** усі кнопки Telegram → через єдиний обробник, який отримує короткий токен від сервера і відкриває `https://t.me/termojet_ua_bot?start=tmj_<токен>`.
3. **Node-бекенд termojet (Hetzner):** таблиця переходів + звернень, ендпоінти створення/резолву токена, відправка GA4 Measurement Protocol, CRM, сповіщення.
4. **Бот (`tg-webhook.php`):** розпізнати токен у `/start`, звернутись до бекенду termojet, зафіксувати start/lead, показати атрибуцію менеджеру в топіку клієнта.
5. **GA4/GTM:** тег для `telegram_click`, воронка, ключова подія `telegram_lead`.
6. **Адмінка:** Telegram-звернення в `/admin/utm` (або окрема вкладка).
7. Наскрізна перевірка + інструкція.

---

## 2. Дані, які зберігаємо

### На сайті (`utm.js`)
- `utm_source, utm_medium, utm_campaign, utm_id, utm_content, utm_term`
- `gclid, gbraid, wbraid, fbclid` (зараз не збираються — додати)
- URL першої сторінки (landing), `document.referrer`, час входу
- **first touch** — `localStorage`, не перезаписується; **last touch** — оновлюється при кожному новому заході з мітками/зовнішнім referrer
- Валідація: лише `[A-Za-z0-9_.\-~%]`, обрізання до 200 символів; GCLID не «відновлюємо»
- Якщо міток немає — нічого не вигадуємо: `source = referrer-домен` або `direct`

### У БД termojet (SQLite, `better-sqlite3`) — нові таблиці
**`tg_clicks`** (один рядок = одне натискання кнопки)
`id, token (UNIQUE), created_at, expires_at (+30 днів), lang, page_url, landing_url, referrer, utm_* , gclid, gbraid, wbraid, fbclid, first_touch JSON, last_touch JSON, ga_client_id, ga_session_id, user_agent_short, used_by_tg_id, used_at`

**`tg_leads`** (одне звернення)
`lead_id (UNIQUE), click_token (nullable), attribution_status (confirmed | no_token | expired | unknown_token | reused_token | old_chat), tg_user_id, tg_name, tg_username, phone, start_at, lead_at, first_msg_type (text/photo/document/voice/contact/service), service, status, crm_synced_at, crm_error`

**`tg_updates`** — `update_id UNIQUE` для ідемпотентності (дублікати webhook відкидаються).

Основний ідентифікатор клієнта — Telegram user ID (username може бути відсутнім).

---

## 3. Кнопка Telegram

Місця: `FloatingActions.jsx` (плаваюча кнопка), `PraysPage.jsx`, посилання з `siteSettings.telegram` (контакти/футер), усі мовні версії (UA, EN, RO, DE, FR; PL прихована — теж підтримати).

Логіка `openTelegram()` (новий `src/utils/telegram.js`):
1. Клік → `dataLayer.push({event:'telegram_click', event_id, page_location, lang})` — **єдиний відправник** (код сайту → dataLayer → GTM), без дубля в GTM-тригері на клік.
2. `POST /api/tg/click` з мітками, сторінкою, `client_id`/`session_id` GA4 (з cookie `_ga`, `_ga_<ID>`) → сервер повертає `{url}`.
3. Таймаут ~1.5 с, короткий стан «Відкриваємо Telegram…». При помилці/таймауті — відкрити фолбек `?start=termojet` (звернення прийметься як `no_token`), без фейкового успіху.
4. Перехід — `window.location.href = url` з обробника кліку (не `window.open` після await — блокується в Safari/in-app браузерах Instagram/Facebook).

Токен: `tmj_` + 22 символи base64url (`crypto.randomBytes(16)`), разом 26 символів ≤ 64, лише `[A-Za-z0-9_-]`. Префікс `tmj_` потрібен, бо бот спільний: так бот одразу знає, що це termojet, і стара схема `?start=termojet` / `?start=tjheatpump` продовжує працювати. UTM/GCLID/персональні дані в `start` не передаються. Rate-limit на `/api/tg/click` (як на інших публічних POST).

---

## 4. Поведінка бота (зміни в `tg-webhook.php`)

Архітектура: бот лишається PHP на tjheatpump-сервері; дані атрибуції — у termojet. Бот звертається до бекенду termojet по HTTPS із спільним секретом:
- `POST https://termojet.com.ua/api/tg/start` `{update_id, token, tg_user_id, name, username}` → `{lead_id, attribution_status, summary}`
- `POST https://termojet.com.ua/api/tg/lead` `{update_id, lead_id, tg_user_id, msg_type, service}` → ok (ідемпотентно: lead фіксується один раз)
- Заголовок `X-TG-Secret`; ці ендпоінти не публічні.
- Якщо бекенд termojet недоступний — бот **працює як зараз** (вітання, номер, чат), подія ставиться в локальну чергу (`private/tg_attr_queue.json`) і дозасилається.

Сценарій:
1. `/start tmj_<токен>` → `/api/tg/start` → прив'язка Telegram ID, `telegram_start`.
2. Вітання (як зараз, мовою з кліку; якщо невідомо — UA) + меню послуг + прохання поділитись номером (діюча логіка «чат лише після номера» не змінюється).
3. Перша змістовна дія — вибір послуги в меню **або** перше повідомлення (текст/фото/документ/голосове) → `/api/tg/lead` → `telegram_lead` один раз. Команди, `/start`, натискання «Назад» — не lead. Передача номера (`contact`) пишеться в `phone`, але сама по собі не lead (окреме поле — можна порахувати окремо).
4. У топіку клієнта менеджер бачить картку атрибуції: `📊 Джерело: google / cpc · Кампанія: … · Сторінка: /catalog/… · lead #123`. GCLID і технічні id у групу не публікуємо.
5. Короткий підсумок у топік 🔵 169 «Termojet — заявки/дзвінки»: дата, послуга, джерело, кампанія, сторінка, lead_id + посилання на топік клієнта.

Особливі випадки:
- `/start` без токена або `?start=termojet` → звернення з `attribution_status = no_token`.
- Прострочений/невідомий/невалідний токен → `expired` / `unknown_token`, клієнту жодних помилок, менеджеру позначка «джерело не визначено».
- Той самий токен від іншого Telegram ID → `reused_token`, первинний лід не чіпаємо.
- Існуючий клієнт (уже має топік) приходить за новим токеном → **новий lead** з новою атрибуцією, той самий топік (розмову не рвемо), у топіку роздільник «🆕 Нове звернення · джерело …».
- Повідомлення без нового `/start` від старого клієнта → не приписуємо новій кампанії (`old_chat`), lead не створюємо повторно.
- Повторний `/start`, повторна доставка webhook → дедуплікація по `update_id` + unique `token`/`lead_id`.
- Бот заблокований → лід лишається, статус доставки видно (вже реалізовано «⚠️ Не доставлено клієнту»).

---

## 5. GA4

- `telegram_click` — з сайту через GTM (тег GA4 Event на кастомну подію `telegram_click`).
- `telegram_start`, `telegram_lead` — з Node-бекенду через **Measurement Protocol** у той самий web stream: `client_id` і `session_id` зі збереженого кліку, `timestamp_micros` = час події (якщо в межах 72 год), параметри `lang`, `page_location` кліку, `attribution_status`.
- Якщо `client_id` немає (блокування cookie, адблок) — серверну подію в GA4 **не** відправляємо і штучний client_id не створюємо; атрибуція лишається в БД/CRM.
- У GA4 **не** передаємо: токен, Telegram ID, username, ім'я, телефон, текст повідомлень.
- Воронка (Explore → Funnel): `telegram_click → telegram_start → telegram_lead`, розбивка за source/medium/campaign/сторінкою/мовою. `telegram_lead` → ключова подія після перевірки.
- Потрібно від власника/маркетолога: **Measurement ID** (`G-…`) і **API secret** (GA4 → Admin → Data streams → Measurement Protocol API secrets). Зберігаються в Hetzner `.env` (`GA4_MEASUREMENT_ID`, `GA4_API_SECRET`).
- Перевірка — через `/debug/mp/collect` і DebugView; HTTP 204 ≠ подія в звіті.

---

## 6. CRM, адмінка, сповіщення

- **CRM** (`backend/crm.js`): при `telegram_lead` — лід із `source = "Termojet · Telegram"`, усі мітки, сторінки, Telegram ID/ім'я/username, телефон (коли з'явиться), послуга. Оновлення за `lead_id` (номер прийшов пізніше → оновити той самий лід). ⚠️ Уточнити, чи CRM-ендпоінт приймає upsert за зовнішнім id; якщо ні — доробити в CRM або слати оновлення окремим методом.
- Спочатку запис у власну БД, потім CRM із повторними спробами (3 спроби з наростаючою паузою) + `crm_error` у БД + повідомлення в групу при остаточному збої.
- **Адмінка** `/admin/utm`: додати джерело «Telegram» (рядки з `tg_leads` + кількість кліків/стартів), CSV-експорт уже є.

---

## 7. Безпека і дані

- Токен бота — як зараз (env на обох серверах). GA4 API secret, `TG_ATTR_SECRET` — лише в `.env` Hetzner, не в коді сайту.
- Webhook бота вже перевіряє секрет Telegram (`X-Telegram-Bot-Api-Secret-Token`) — переконатись, що ввімкнено.
- Логи без GCLID/телефонів (маскування), обмеження довжини URL, у `page_url` прибирати query-параметри, крім дозволених міток.
- Строк зберігання (пропозиція: кліки без ліда — 90 днів, ліди — як у CRM) і доповнення `/privacy` — погодити з власницею.
- **Згода на cookie:** на сайті зараз немає cookie-банера/Consent Mode. Для України це не блокер, але якщо потрібна відповідність ТЗ/GDPR (EN/RO/DE/FR аудиторії) — окремий пункт: банер + Consent Mode v2 у GTM, і читати `client_id` лише за згодою.
- Бекап SQLite — входить у загальний бекап Hetzner (перевірити, що `backend/db/*.sqlite` туди потрапляє).

---

## 8. Критерії приймання

1. Перехід `?utm_source=test&utm_campaign=A&gclid=TEST123` → кнопка TG → Start → повідомлення: в одному ліді (БД, CRM, `/admin/utm`) ті самі мітки й GCLID; у топіку менеджера — джерело/кампанія; у GA4 DebugView — 3 події.
2. Дві тестові кампанії A і B (різні браузери/акаунти) → два окремі ліди з правильними джерелами.
3. Перехід без UTM → лід створюється, кампанія порожня, джерело = referrer/direct.
4. Повторний `/start`, повторне повідомлення, повторна доставка webhook → без дублів.
5. Старе посилання / `?start=termojet` / зіпсований токен → лід із позначкою «без атрибуції».
6. Усі кнопки TG на UA/EN/RO/DE/FR працюють за новою схемою; перевірено мобільний Safari/Chrome і in-app браузер Instagram/Facebook.
7. Менеджер отримує сповіщення і відповідає клієнту з топіка (діючий механізм).
8. tjheatpump-кнопки (`?start=tjheatpump`) працюють без змін.
9. Бекенд termojet вимкнено → кнопка відкриває бота (фолбек), бот працює, події дозасилаються після відновлення.
10. Передано: схема полів, де що розміщено, як дивитись воронку в GA4 і ліди в адмінці/CRM, що робити при збої.

---

## 9. Що потрібно від власниці / маркетолога

1. GA4 Measurement ID + API secret.
2. Рішення: чи потрібен cookie-банер (Consent Mode) — окремий етап.
3. Що вважати lead: перше повідомлення/вибір послуги (за ТЗ) чи передачу номера.
4. Строк зберігання даних, текст для `/privacy`.
5. Чи поширювати схему на tjheatpump (той самий бот) — наступним етапом.
6. Імпорт конверсій у Google Ads — окремий етап (не входить).

## 10. Орієнтовний порядок і обсяг

| Етап | Що | Оцінка |
|---|---|---|
| 1 | `utm.js` + `openTelegram()` + всі кнопки | 0.5 дня |
| 2 | Node: таблиці, `/api/tg/click|start|lead`, CRM, MP | 1 день |
| 3 | `tg-webhook.php`: токен, черга, картки в топіках | 1 день |
| 4 | GTM-тег, воронка GA4, адмінка | 0.5 дня |
| 5 | Тести (сценарії 1–9), документація, деплой обох серверів | 0.5–1 день |
