# ប្រព័ន្ធដំណើរការលើ Cloudflare Workers + D1 SQLite ($0/ខែ, មិនចេះ Sleep 24/7)

ប្រព័ន្ធនេះត្រូវបានដំឡើង និងដំណើរការជាផ្លូវការលើ **Cloudflare Workers + Cloudflare D1 (SQLite Database)** ដែលភ្ញាក់ទទួលសារក្នុងល្បឿន **~4ms** គ្រប់ពេលវេលា 24/7 ដោយគ្មានបញ្ហា Server ដេកលក់ (`502 Bad Gateway`) និងមិនបាច់ប្រើកាតធនាគារឡើយ។

---

## ព័ត៌មានប្រព័ន្ធ Live បច្ចុប្បន្ន
- **Web Dashboard & API URL:** `https://khmer-finance-telegram-bot.mongkul-edu-kh.workers.dev`
- **Telegram Webhook URL:** `https://khmer-finance-telegram-bot.mongkul-edu-kh.workers.dev/webhook/telegram`
- **Cloudflare D1 Database:** `khmer-finance-db` (`7137ab7b-ad72-45db-9dc0-d49914257aa5`, តំបន់ APAC)
- **US-Pinned Durable Object Relay:** `GeminiUsRelay` (បញ្ជូនសំណើ AI តាមតំបន់អាមេរិកខាងលិច `wnam` ដោយស្វ័យប្រវត្តិ ដើម្បីកុំឱ្យជាប់ Geo-block របស់ Gemini API)
- **Cron Triggers ស្វ័យប្រវត្តិលើ Cloudflare:**
  1. `*/2 * * * *` (រៀងរាល់ 2 នាទីម្តង) — ឆែក Queue សារដែលរង់ចាំ Retry ក្នុង D1 និង Sync ទិន្នន័យដែលនៅសល់ចូល Google Sheet
  2. `0 9 * * *` (`16:00` ម៉ោងភ្នំពេញ) — ផ្ញើរបាយការណ៍ Excel ២ Sheets ដោយស្វ័យប្រវត្តិនៅថ្ងៃទី 27 (វដ្តថ្ងៃ 28 ខែមុន → 27 ខែនេះ)
  3. `0 2 * * *` (`09:00` ម៉ោងភ្នំពេញ) — រំលឹកបង់វិក្កយបត្រទឹករៀងរាល់ 2 ខែម្តង (ថ្ងៃទី 16–18)

---

## ពាក្យបញ្ជាសម្រាប់គ្រប់គ្រង ឬកែប្រែកូដថ្ងៃក្រោយ

```powershell
cd c:\xampp\htdocs\automation

# 1. រត់ Unit Tests ទាំងអស់ (Node + Cloudflare + D1 + Fast XLSX)
node --test test/app.test.js test/cloudflare.test.js

# 2. Deploy កូដថ្មីឡើង Cloudflare Workers
npm run cf:deploy

# 3. មើល Live Logs ពេលកំពុងប្រើ Telegram Bot ផ្ទាល់
npm run cf:tail
```
