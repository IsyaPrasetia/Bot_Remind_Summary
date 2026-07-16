# Bot Reminder & Summary - WhatsApp Medical Education Bot

WhatsApp bot yang memantau dua website pendidikan medis (PSI dan Arteria MedPro), mendeteksi perubahan konten, mengekstrak data dari PDF via AI lokal (Ollama), dan mengirim notifikasi ke grup WhatsApp.

## Fitur

- **Web Monitoring** - Crawl website PSI & Arteria MedPro setiap 1 jam, deteksi perubahan konten
- **PDF Processing** - Validasi & ekstrak data dari PDF upload di grup WhatsApp via Ollama AI
- **Daily Report** - Kirim laporan harian otomatis jam 08:00 WIB
- **Chat Commands** - `!belum` (list PDF belum masuk web) dan `!sudah` (list PDF sudah masuk web)
- **Auto Archive** - Entry yang sudah "SUDAH MASUK" otomatis dipindah ke archive

## Requirements

- **Node.js v24+**
- **Ollama** - AI lokal untuk ekstraksi data PDF
- **WhatsApp** - Akun WhatsApp untuk bot (scan QR code saat pertama kali)

## Instalasi

```bash
# Clone repo
git clone https://github.com/IsyaPrasetia/Bot_Remind_Summary.git
cd Bot_Remind_Summary

# Install dependencies
npm install

# Jalankan Ollama (pastikan model qwen2.5:1.5b sudah di-pull)
ollama pull qwen2.5:1.5b

# Jalankan bot
node admin.js
```

## Konfigurasi

Edit bagian `KONFIGURASI OPERASIONAL PRODUCTION` di `admin.js`:

```javascript
const NOMOR_WA_ADMIN = '####################';   // Nomor WA admin
const GRUP_PSI = '####################@g.us';       // ID grup WhatsApp PSI
const GRUP_ARTERIA = '####################@g.us';   // ID grup WhatsApp Arteria
```

Untuk mendapatkan ID grup, jalankan:
```bash
node Grupcek.js
```
Lalu scan QR code, program akan menampilkan semua ID grup yang diikuti.

## Dependencies

| Package | Fungsi |
|---------|--------|
| `@whiskeysockets/baileys` | WhatsApp Web API (tanpa browser) |
| `@hapi/boom` | Error handling untuk Baileys |
| `pino` | Logger untuk Baileys |
| `qrcode-terminal` | Tampilkan QR code di terminal |
| `axios` | HTTP request untuk crawl website & Ollama API |
| `cheerio` | Parse HTML & ekstrak konten website |
| `pdf-parse-fork` | Parse file PDF (Node.js 24+ compatible) |

## File Structure

```
├── admin.js              # Main bot ( semua logic ada di sini)
├── Grupcek.js            # Utility untuk list ID grup WhatsApp
├── database.json         # Tracking PDF yang diproses (auto-generated)
├── archive.json          # Arsip entry yang sudah masuk website (auto-generated)
├── log-reminder.json     # Log tanggal laporan harian (auto-generated)
├── cache-psi.txt         # Cache konten website PSI (auto-generated)
├── cache-arteria.txt     # Cache konten website Arteria (auto-generated)
├── package.json
└── .gitignore
```

## Commands

| Command | Fungsi |
|---------|--------|
| `!belum` | Tampilkan list PDF yang BELUM masuk ke website |
| `!sudah` | Tampilkan list PDF yang SUDAH masuk ke website |
| Kirim PDF | Bot akan proses, validasi, dan simpan ke database |

## Cara Kerja

1. Bot start → scan QR code WhatsApp
2. Crawl website PSI & Arteria → simpan cache
3. Setiap 1 jam → cek perubahan konten website
4. Jika ada perubahan → kirim notifikasi ke grup
5. Saat PDF dikirim ke grup → bot download, parse, ekstrak data via AI
6. Jam 08:00 WIB → kirim laporan harian ke kedua grup

## License

Private use.
