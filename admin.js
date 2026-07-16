const { default: makeWASocket, useMultiFileAuthState, downloadMediaMessage, DisconnectReason, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const pino = require('pino');
const { Boom } = require('@hapi/boom');
const qrcode = require('qrcode-terminal');
const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');

// Menggunakan fork modern yang mendukung penuh Node.js v24+
const pdfParser = require('pdf-parse-fork');

// --- KONFIGURASI OPERASIONAL PRODUCTION ---
const NOMOR_WA_ADMIN = '####################';
const INTERVAL_CEK = 60 * 60 * 1000;
const JAM_KIRIM_HARIAN = 8;

// --- ENTITAS 1: PSI ---
const URL_PSI = 'https://www.pondoksehatindonesia.com/';
const GRUP_PSI = '####################@g.us';

// --- ENTITAS 2: ARTERIA MEDPRO ---
const URL_ARTERIA = 'https://www.arteriamedpro.com/';
const GRUP_ARTERIA = '####################@g.us';

// CONFIG AI JALUR LOKAL
const NAMA_MODEL_AI = 'qwen2.5:1.5b';
const DB_FILE = './database.json';
const ARCHIVE_FILE = './archive.json';
const LOG_FILE = './log-reminder.json';
const CACHE_PSI = './cache-psi.txt';
const CACHE_ARTERIA = './cache-arteria.txt';
const AUTH_DIR = './auth';

// Global socket reference
let sock = null;
let pemantauanSudahDimulai = false;
let intervalPemantauan = null;

// PROTEKSI DATABASE SAFE-READ
function bacaDatabase() {
    try {
        if (!fs.existsSync(DB_FILE)) { fs.writeFileSync(DB_FILE, '[]', 'utf8'); return []; }
        const isi = fs.readFileSync(DB_FILE, 'utf8').trim();
        if (!isi) { fs.writeFileSync(DB_FILE, '[]', 'utf8'); return []; }
        return JSON.parse(isi);
    } catch (errDb) {
        console.error("Database kosong/corrupt! Mengatur ulang ke format bersih.");
        fs.writeFileSync(DB_FILE, '[]', 'utf8');
        return [];
    }
}

function simpanDatabase(dataBaru) {
    try { fs.writeFileSync(DB_FILE, JSON.stringify(dataBaru, null, 2), 'utf8'); } catch(e) { console.error("Gagal simpan DB:", e); }
}

function bacaArsip() {
    try {
        if (!fs.existsSync(ARCHIVE_FILE)) { fs.writeFileSync(ARCHIVE_FILE, '[]', 'utf8'); return []; }
        const isi = fs.readFileSync(ARCHIVE_FILE, 'utf8').trim();
        if (!isi) { fs.writeFileSync(ARCHIVE_FILE, '[]', 'utf8'); return []; }
        return JSON.parse(isi);
    } catch (errDb) {
        console.error("Arsip corrupt! Mengatur ulang.");
        fs.writeFileSync(ARCHIVE_FILE, '[]', 'utf8');
        return [];
    }
}

function simpanArsip(data) {
    try { fs.writeFileSync(ARCHIVE_FILE, JSON.stringify(data, null, 2), 'utf8'); } catch(e) { console.error("Gagal simpan arsip:", e); }
}

function arsipkanYangSudahMasuk() {
    try {
        let db = bacaDatabase();
        const belumMasuk = db.filter(item => item.statusWebsite.includes('BELUM MASUK'));
        const sudahMasuk = db.filter(item => item.statusWebsite.includes('SUDAH MASUK'));

        if (sudahMasuk.length === 0) return;

        const arsip = bacaArsip();
        arsip.push(...sudahMasuk);
        simpanArsip(arsip);
        simpanDatabase(belumMasuk);

        console.log(`[Arsip] ${sudahMasuk.length} entry dipindah ke archive.json`);
    } catch (e) { console.error("Gagal arsipkan data:", e.message); }
}

function ambilTanggalTerakhir() {
    try {
        if (!fs.existsSync(LOG_FILE)) { return ''; }
        const data = fs.readFileSync(LOG_FILE, 'utf8').trim();
        if (!data) return '';
        return JSON.parse(data).lastReminderDate || '';
    } catch (e) { return ''; }
}
function simpanTanggalTerakhir(tanggalTeks) {
    try { fs.writeFileSync(LOG_FILE, JSON.stringify({ lastReminderDate: tanggalTeks }), 'utf8'); } catch (e) {}
}

// CLEAN CRAWLER
function ekstrakKontenBersihPSI($) {
    $('header, footer, nav, script, style, #header, .header, #footer, .footer, .menu').remove();
    let areaUtama = $('main, article, #content, .content, #main').first();
    let teksHasil = areaUtama.length ? areaUtama.text() : $('body').text();
    return teksHasil.trim().replace(/\s+/g, ' ');
}

function ekstrakKontenBersihArteria($) {
    $('header, footer, nav, script, style, #header, .header, #footer, .footer, .menu, .elementor-location-header').remove();
    let areaUtama = $('main, article, .elementor-page, #content, .content, .main').first();
    let teksHasil = areaUtama.length ? areaUtama.text() : $('body').text();
    return teksHasil.trim().replace(/\s+/g, ' ');
}

// AUTO-REFRESH DATABASE
function ekstrakKataKunci(namaFile) {
    // "registrasi-Arteria-Manajemen Code Stroke.pdf" → ["manajemen", "code", "stroke"]
    const parts = namaFile.replace(/\.pdf$/i, '').split(/[\s-]+/);
    return parts.slice(2).map(s => s.toLowerCase().replace(/[^a-zA-Z0-9]/g, '')).filter(s => s.length > 2);
}

function cocokkanKonten(teksWeb, kataKunci) {
    // Minimal 3 kata kunci harus muncul di teks web
    const matched = kataKunci.filter(k => teksWeb.includes(k));
    return matched.length >= 3;
}

function segarkanStatusDatabasePSI(kontenWeb) {
    console.log(`[Database Sync] Menyegarkan status data berkas PSI...`);
    try {
        let db = bacaDatabase();
        let adaPerubahanDb = false;
        const bersihWeb = kontenWeb.toLowerCase().replace(/\s+/g, ' ');

        db = db.map(item => {
            if (item.entitas === 'PSI' && item.statusWebsite.includes('BELUM MASUK')) {
                const bersihTgl = item.tanggalAcara.toLowerCase().replace(/[^a-zA-Z0-9\s]/g, '').trim();
                const kataKunci = ekstrakKataKunci(item.namaFile);

                if (bersihWeb.includes(bersihTgl) && cocokkanKonten(bersihWeb, kataKunci)) {
                    console.log(`Berkas [PSI] "${item.namaFile}" SUDAH MASUK ke website!`);
                    item.statusWebsite = "SUDAH MASUK";
                    adaPerubahanDb = true;
                }
            }
            return item;
        });
        if (adaPerubahanDb) { simpanDatabase(db); arsipkanYangSudahMasuk(); }
    } catch (err) { console.error(`Gagal sinkronisasi database PSI:`, err.message); }
}

function segarkanStatusDatabaseArteria(kontenWeb) {
    console.log(`[Database Sync] Menyegarkan status data berkas Arteria...`);
    try {
        let db = bacaDatabase();
        let adaPerubahanDb = false;
        const bersihWeb = kontenWeb.toLowerCase().replace(/\s+/g, ' ');

        db = db.map(item => {
            if (item.entitas === 'Arteria' && item.statusWebsite.includes('BELUM MASUK')) {
                const bersihTgl = item.tanggalAcara.toLowerCase().replace(/[^a-zA-Z0-9\s]/g, '').trim();
                const kataKunci = ekstrakKataKunci(item.namaFile);

                if (bersihWeb.includes(bersihTgl) && cocokkanKonten(bersihWeb, kataKunci)) {
                    console.log(`Berkas [Arteria] "${item.namaFile}" SUDAH MASUK ke website!`);
                    item.statusWebsite = "SUDAH MASUK";
                    adaPerubahanDb = true;
                }
            }
            return item;
        });
        if (adaPerubahanDb) { simpanDatabase(db); arsipkanYangSudahMasuk(); }
    } catch (err) { console.error(`Gagal sinkronisasi database Arteria:`, err.message); }
}

const daftarBulan = {
    januari: 0, februari: 1, maret: 2, april: 3, mei: 4, juni: 5,
    juli: 6, agustus: 7, september: 8, oktober: 9, november: 10, desember: 11
};

function parseTanggalIndo(teksTanggal) {
    if (!teksTanggal) return new Date(0);
    const bagian = teksTanggal.toLowerCase().replace(/[^a-zA-Z0-9\s]/g, '').trim().split(/\s+/);
    if (bagian.length < 2) return new Date(0);
    const hari = parseInt(bagian[0]);
    const bulan = daftarBulan[bagian[1]];
    const tahun = parseInt(bagian[2]) || new Date().getFullYear();
    if (bulan === undefined || isNaN(hari)) return new Date(0);
    return new Date(tahun, bulan, hari);
}

function waktuWIB() {
    return new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', hour: 'numeric', minute: 'numeric', hour12: false });
}

function jamWIB() {
    return parseInt(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta', hour: 'numeric', hour12: false }));
}

function tanggalWIB() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }); // returns YYYY-MM-DD
}
function dapatkanTeksTambahanBelumMasuk(entitas) {
    try {
        const db = bacaDatabase();
        const daftarBelumMasuk = db.filter(item => item.entitas === entitas && item.statusWebsite.includes('BELUM MASUK'));
        // Sort by date (nearest first)
        daftarBelumMasuk.sort((a, b) => parseTanggalIndo(a.tanggalAcara) - parseTanggalIndo(b.tanggalAcara));

        if (daftarBelumMasuk.length === 0) {
            return `\n\n🎉 *Catatan Admin:* Semua dokumen PDF entitas ${entitas} sudah ter-input rapi di website.`;
        }

        let teksTambahan = `\n\n⚠️ *REMINDER BELUM DIMASUKKAN KE WEB ${entitas.toUpperCase()}:*`;
        daftarBelumMasuk.forEach((item, index) => {
            const namaDariFile = item.namaFile.replace(/\.pdf$/i, '').split(/[\s-]+/).slice(2).join(' ');
            const namaTampil = item.namaAcara.length > namaDariFile.length ? item.namaAcara : namaDariFile;
            teksTambahan += `\n${index + 1}. 📌 *${namaTampil}*\n   📅 Tanggal: ${item.tanggalAcara} | 📄 File: _${item.namaFile}_\n   -------------------------`;
        });
        return teksTambahan;
    } catch (err) { return ''; }
}

function dapatkanRangkumanJadwal(htmlData, entitas) {
    const $ = cheerio.load(htmlData);
    $('header, footer, nav, #header, #footer').remove();
    const seluruhTeks = $('body').text();
    const polaTanggal = /(\d{1,2})\s+(Januari|Februari|Maret|April|Mei|Juni|Juli|Agustus|September|Oktober|November|Desember)\s+(\d{4})/gi;
    const temukanTanggal = seluruhTeks.match(polaTanggal);

    if (!temukanTanggal) return '\nTIDAK ADA JADWAL WEBINAR MENDATANG.';

    const tanggalHariIni = new Date();
    tanggalHariIni.setHours(0, 0, 0, 0);

    const kumpulanTanggalUnik = [...new Set(temukanTanggal)];
    let daftarWebinarValid = [];

    for (const teksTgl of kumpulanTanggalUnik) {
        const bagian = teksTgl.split(/\s+/);
        if (!bagian[1] || !bagian[2]) continue;
        const namaBulan = bagian[1].toLowerCase();
        if (daftarBulan[namaBulan] === undefined) continue;

        const tglObj = new Date(parseInt(bagian[2]), daftarBulan[namaBulan], parseInt(bagian[0]));
        const sisaHari = Math.ceil((tglObj.getTime() - tanggalHariIni.getTime()) / (1000 * 60 * 60 * 24));

        if (sisaHari >= 1) { daftarWebinarValid.push({ teks: teksTgl, sisa: sisaHari, obj: tglObj }); }
    }

    daftarWebinarValid.sort((a, b) => a.obj - b.obj);
    if (daftarWebinarValid.length === 0) return '\nTIDAK ADA JADWAL WEBINAR MENDATANG.';

    // Cross-reference dengan database: cari nama webinar per tanggal
    let dbEntries = [];
    try { dbEntries = bacaDatabase(); } catch (_) {}
    const dbEntitas = entitas ? dbEntries.filter(e => e.entitas === entitas) : [];

    let teksRangkuman = '\n📋 *Daftar Webinar Mendatang:*';
    daftarWebinarValid.forEach(w => {
        // Cari nama-nama webinar dari database yang tanggalnya cocok
        const namaBulanTgl = w.obj.toLocaleDateString('id-ID', { month: 'long', day: 'numeric', year: 'numeric' });
        const matchingEntries = dbEntitas.filter(e => {
            const tglEntry = e.tanggalAcara.toLowerCase().replace(/[^a-zA-Z0-9\s]/g, '').trim();
            const tglWeb = w.teks.toLowerCase().replace(/[^a-zA-Z0-9\s]/g, '').trim();
            return tglEntry.includes(tglWeb) || tglWeb.includes(tglEntry);
        });

        if (matchingEntries.length > 0) {
            teksRangkuman += `\n\n📅 *${w.teks}* (dalam *${w.sisa} Hari*)`;
            matchingEntries.forEach(e => {
                teksRangkuman += `\n   📌 ${e.namaAcara}`;
            });
        } else {
            teksRangkuman += `\n\n📅 *${w.teks}* (dalam *${w.sisa} Hari*)`;
        }
    });
    return teksRangkuman;
}

async function kirimPesanAman(grupTarget, pesanUtama, konteksPesan) {
    try {
        await sock.sendMessage(grupTarget, { text: pesanUtama });
        console.log(`Laporan [${konteksPesan}] sukses dikirim.`);
    } catch (errGrup) {
        console.error(`Gagal mengirim ke Grup [${konteksPesan}]:`, errGrup.message);
    }
}

// Helper: extract text body from Baileys message
function ambilTeksPesan(msg) {
    return msg.message?.conversation
        || msg.message?.extendedTextMessage?.text
        || msg.message?.buttonsResponseMessage?.selectedButtonId
        || msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId
        || '';
}

// Helper: check if message has document
function apakahAdaDokumen(msg) {
    return !!(msg.message?.documentMessage);
}

// Helper: get document info from message
function ambilInfoDokumen(msg) {
    const doc = msg.message?.documentMessage;
    if (!doc) return null;
    return {
        fileName: doc.fileName || 'Dokumen.pdf',
        mimetype: doc.mimetype || '',
        fileLength: doc.fileLength || 0,
    };
}

// =========================================================================
// ENGINE CRAWLER WEB AUTOMATION
// =========================================================================
async function mulaiPemantauan() {
    console.log('Memulai pengecekan awal website PSI & Arteria...');

    let htmlPsi = "";
    try {
        const resPsi = await axios.get(URL_PSI, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        htmlPsi = resPsi.data;
        const $psi = cheerio.load(htmlPsi);
        let currentContentPsi = ekstrakKontenBersihPSI($psi);

        if (currentContentPsi.length > 100) {
            let lastContentPsi = fs.existsSync(CACHE_PSI) ? fs.readFileSync(CACHE_PSI, 'utf8') : '';
            if (lastContentPsi && currentContentPsi !== lastContentPsi) {
                const jadwal = dapatkanRangkumanJadwal(htmlPsi, 'PSI');
                const belum = dapatkanTeksTambahanBelumMasuk('PSI');
                await kirimPesanAman(GRUP_PSI, `*🔔 NOTIFIKASI UPDATE WEBSITE PSI (TERLEWAT)*\n\nSistem mendeteksi adanya update terbaru di website PSI saat bot offline.\n\nSilakan cek: ${URL_PSI}${jadwal}${belum}`, 'Update Terlewat PSI');
            }
            fs.writeFileSync(CACHE_PSI, currentContentPsi, 'utf8');
            segarkanStatusDatabasePSI(currentContentPsi);
        }
    } catch (e) { console.error('Gagal crawling awal PSI:', e.message); }

    let htmlArteria = "";
    try {
        const resArt = await axios.get(URL_ARTERIA, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        htmlArteria = resArt.data;
        const $art = cheerio.load(htmlArteria);
        let currentContentArt = ekstrakKontenBersihArteria($art);

        if (currentContentArt.length > 100) {
            let lastContentArt = fs.existsSync(CACHE_ARTERIA) ? fs.readFileSync(CACHE_ARTERIA, 'utf8') : '';
            if (lastContentArt && currentContentArt !== lastContentArt) {
                const jadwal = dapatkanRangkumanJadwal(htmlArteria, 'Arteria');
                const belum = dapatkanTeksTambahanBelumMasuk('Arteria');
                await kirimPesanAman(GRUP_ARTERIA, `*🔔 NOTIFIKASI UPDATE WEBSITE ARTERIA (TERLEWAT)*\n\nSistem mendeteksi adanya update terbaru di website Arteria saat bot offline.\n\nSilakan cek: ${URL_ARTERIA}${jadwal}${belum}`, 'Update Terlewat Arteria');
            }
            fs.writeFileSync(CACHE_ARTERIA, currentContentArt, 'utf8');
            segarkanStatusDatabaseArteria(currentContentArt);
        }
    } catch (e) { console.error('Gagal crawling awal Arteria:', e.message); }

    const tanggalHariIniTeks = tanggalWIB();
    const tanggalTerakhirKirim = ambilTanggalTerakhir();

    if (tanggalTerakhirKirim !== tanggalHariIniTeks) {
        if (htmlPsi) {
            const j = dapatkanRangkumanJadwal(htmlPsi, 'PSI');
            const b = dapatkanTeksTambahanBelumMasuk('PSI');
            await kirimPesanAman(GRUP_PSI, `*🤖 BOT PSI OPERASIONAL*\n\nSistem pemantauan berkala website PSI telah aktif.\n${j}${b}`, 'Startup PSI');
        }
        if (htmlArteria) {
            const j = dapatkanRangkumanJadwal(htmlArteria, 'Arteria');
            const b = dapatkanTeksTambahanBelumMasuk('Arteria');
            await kirimPesanAman(GRUP_ARTERIA, `*🤖 BOT ARTERIA OPERASIONAL*\n\nSistem pemantauan berkala website Arteria MedPro telah aktif.\n${j}${b}`, 'Startup Arteria');
        }
        simpanTanggalTerakhir(tanggalHariIniTeks);
    }

    intervalPemantauan = setInterval(async () => {
        const jam = jamWIB();
        const tglTeks = tanggalWIB();
        const tglLast = ambilTanggalTerakhir();

        console.log(`[${waktuWIB()} WIB] Menjalankan siklus pemantauan berkala...`);

        try {
            const rPsi = await axios.get(URL_PSI, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            const $psi = cheerio.load(rPsi.data);
            let curPsi = ekstrakKontenBersihPSI($psi);
            let oldPsi = fs.existsSync(CACHE_PSI) ? fs.readFileSync(CACHE_PSI, 'utf8') : '';

            if (curPsi.length > 100 && curPsi !== oldPsi) {
                const j = dapatkanRangkumanJadwal(rPsi.data, 'PSI');
                const b = dapatkanTeksTambahanBelumMasuk('PSI');
                await kirimPesanAman(GRUP_PSI, `*🔔 NOTIFIKASI UPDATE WEBSITE PSI*\n\nAda perubahan materi terbaru di website PSI.\n\nSilakan cek langsung: ${URL_PSI}${j}${b}`, 'Live Update PSI');
                fs.writeFileSync(CACHE_PSI, curPsi, 'utf8');
                segarkanStatusDatabasePSI(curPsi);
            }
        } catch (err) { console.error('Kendala siklus berkala PSI:', err.message); }

        try {
            const rArt = await axios.get(URL_ARTERIA, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            const $art = cheerio.load(rArt.data);
            let curArt = ekstrakKontenBersihArteria($art);
            let oldArt = fs.existsSync(CACHE_ARTERIA) ? fs.readFileSync(CACHE_ARTERIA, 'utf8') : '';

            if (curArt.length > 100 && curArt !== oldArt) {
                const j = dapatkanRangkumanJadwal(rArt.data, 'Arteria');
                const b = dapatkanTeksTambahanBelumMasuk('Arteria');
                await kirimPesanAman(GRUP_ARTERIA, `*🔔 NOTIFIKASI UPDATE WEBSITE ARTERIA*\n\nAda perubahan materi terbaru di website Arteria MedPro.\n\nSilakan cek langsung: ${URL_ARTERIA}${j}${b}`, 'Live Update Arteria');
                fs.writeFileSync(CACHE_ARTERIA, curArt, 'utf8');
                segarkanStatusDatabaseArteria(curArt);
            }
        } catch (err) { console.error('Kendala siklus berkala Arteria:', err.message); }

        if (jam === JAM_KIRIM_HARIAN && tglLast !== tglTeks) {
            try {
                const rP = await axios.get(URL_PSI, { headers: { 'User-Agent': 'Mozilla/5.0' } });
                const jP = dapatkanRangkumanJadwal(rP.data, 'PSI');
                const bP = dapatkanTeksTambahanBelumMasuk('PSI');
                await kirimPesanAman(GRUP_PSI, `*📅 LAPORAN HARIAN WEBINAR PSI*\n\nHalo Admin, berikut status aktivitas terkini dari website PSI:\n${jP}${bP}`, 'Harian PSI');
            } catch (e) {}

            try {
                const rA = await axios.get(URL_ARTERIA, { headers: { 'User-Agent': 'Mozilla/5.0' } });
                const jA = dapatkanRangkumanJadwal(rA.data, 'Arteria');
                const bA = dapatkanTeksTambahanBelumMasuk('Arteria');
                await kirimPesanAman(GRUP_ARTERIA, `*📅 LAPORAN HARIAN WEBINAR ARTERIA*\n\nHalo Admin, berikut status aktivitas terkini dari website Arteria:\n${jA}${bA}`, 'Harian Arteria');
            } catch (e) {}

            simpanTanggalTerakhir(tglTeks);
        }
    }, INTERVAL_CEK);
}

// =========================================================================
// INTERAKSI CHAT - BAILEYS
// =========================================================================
async function prosesDokumenPDF(msg) {
    const chatId = msg.key.remoteJid;
    const infoDokumen = ambilInfoDokumen(msg);
    if (!infoDokumen) return;

    let entitasPesan = null;
    if (chatId === GRUP_PSI) entitasPesan = 'PSI';
    if (chatId === GRUP_ARTERIA) entitasPesan = 'Arteria';
    if (!entitasPesan) return;

    const namaFile = infoDokumen.fileName;
    console.log(`Berkas masuk dari [${entitasPesan}]: ${namaFile}`);

    // Validasi nama file
    const namaFileLower = namaFile.toLowerCase();
    if (entitasPesan === 'PSI' && !namaFileLower.includes('psi')) {
        await sock.sendMessage(chatId, { text: '⚠️ *VALIDASI ERROR:* Berkas ditolak. Anda mengirimkan dokumen non-PSI ke dalam Grup Utama PSI. Mohon periksa nama berkas Anda.' });
        return;
    }
    if (entitasPesan === 'Arteria' && !namaFileLower.includes('arteria')) {
        await sock.sendMessage(chatId, { text: '⚠️ *VALIDASI ERROR:* Berkas ditolak. Anda mengirimkan dokumen non-Arteria ke dalam Grup Utama Arteria. Mohon periksa nama berkas Anda.' });
        return;
    }

    // LANGKAH 1: Download media dengan Baileys (built-in, anti-rusak)
    let pdfBuffer;
    try {
        const stream = await downloadMediaMessage(msg, 'buffer', { });
        pdfBuffer = Buffer.from(stream);
        console.log(`[${entitasPesan}] Media berhasil diunduh, size: ${pdfBuffer.length} bytes`);
    } catch (errDl) {
        const errMsg = (errDl instanceof Error) ? errDl.message : String(errDl);
        console.error(`[${entitasPesan}] Gagal mengunduh media:`, errMsg);
        await sock.sendMessage(chatId, { text: '⚠️ *Gagal mengunduh berkas.* Silakan kirim ulang PDF-nya.' });
        return;
    }

    // Validasi PDF
    if (!pdfBuffer || pdfBuffer.length < 100 || pdfBuffer.toString('ascii', 0, 5) !== '%PDF-') {
        console.error(`[${entitasPesan}] Buffer bukan PDF valid. Header: "${pdfBuffer ? pdfBuffer.toString('ascii', 0, 10) : 'null'}" | Size: ${pdfBuffer ? pdfBuffer.length : 0}`);
        await sock.sendMessage(chatId, { text: '⚠️ *Berkas ditolak.* File yang dikirim bukan PDF yang valid.' });
        return;
    }

    // LANGKAH 2: Parse PDF
    let teksMentah;
    try {
        const dataPdf = await pdfParser(pdfBuffer);
        teksMentah = dataPdf.text;
    } catch (e) {
        console.error(`[${entitasPesan}] Gagal parse PDF:`, e.message || e);
        await sock.sendMessage(chatId, { text: '⚠️ *Gagal membaca PDF.* Berkas mungkin terkunci/terproteksi atau rusak.' });
        return;
    }

    // LANGKAH 3: Validasi isi dokumen
    const teksValidasi = teksMentah.toLowerCase();
    const apakahKemenkesAsli = teksValidasi.includes('kementerian kesehatan') && teksValidasi.includes('registrasi') && teksValidasi.includes('kompetensi');

    if (!apakahKemenkesAsli) return;

    if (entitasPesan === 'PSI' && !teksValidasi.includes('internasional')) {
        await sock.sendMessage(chatId, { text: '⚠️ *VALIDASI ISI DITOLAK:* Dokumen ini tidak memuat cakupan *Internasional*. Berkas resmi PSI wajib memiliki cakupan Internasional.' });
        return;
    }
    if (entitasPesan === 'Arteria' && !teksValidasi.includes('nasional')) {
        await sock.sendMessage(chatId, { text: '⚠️ *VALIDASI ISI DITOLAK:* Dokumen ini tidak memuat cakupan *Nasional*. Berkas resmi Arteria wajib memiliki cakupan Nasional.' });
        return;
    }

    // LANGKAH 4: Ekstraksi nama acara via regex langsung dari teks PDF
    let namaAcara = 'Tidak diketahui';
    let tanggalAcara = 'Tidak diketahui';

    // Nama: langsung setelah "Nama:" atau "Nama :" sampai akhir baris
    const polaNama = /Nama\s*:\s*(.+)/i;
    const cocokNama = teksMentah.match(polaNama);
    if (cocokNama && cocokNama[1] && cocokNama[1].trim().length > 2) {
        const namaBersih = cocokNama[1].trim().replace(/\s+/g, ' ').replace(/\r/g, '').replace(/:\s*$/, '').trim();
        namaAcara = namaBersih.toLowerCase().startsWith('webinar') ? namaBersih : 'Webinar ' + namaBersih;
        console.log(`[${entitasPesan}] Nama acara (regex): ${namaAcara}`);
    } else {
        console.log(`[${entitasPesan}] Regex Nama gagal, coba AI fallback...`);
    }

    // Tanggal: "Waktu Pelaksanaan:text" atau "Tanggal:text"
    const polaTanggal = /(?:Waktu Pelaksanaan|Tanggal)\s*:\s*(.+)/i;
    const cocokTanggal = teksMentah.match(polaTanggal);
    if (cocokTanggal && cocokTanggal[1] && cocokTanggal[1].trim().length > 2) {
        tanggalAcara = cocokTanggal[1].trim()
            .replace(/\s*[sS]\/[dD]\s*.*/i, '')
            .replace(/\s+/g, ' ')
            .replace(/\r/g, '')
            .trim();
        console.log(`[${entitasPesan}] Tanggal acara (regex): ${tanggalAcara}`);
    } else {
        console.log(`[${entitasPesan}] Regex Tanggal gagal, coba AI fallback...`);
    }

    // LANGKAH 5: Ekstraksi AI via Ollama (ringkasan dari full teks)
    const teksUntukAI = teksMentah.substring(0, 8000);
    let hasilAI;
    try {
        const response = await axios({
            method: 'post',
            url: 'http://127.0.0.1:11434/api/generate',
            timeout: 0,
            data: {
                model: NAMA_MODEL_AI,
                prompt: `Kamu adalah sistem ekstraksi data. Ekstrak dari teks dokumen Kemenkes ini.

ATURAN:
1. Jangan pakai markdown seperti ###, **, ===.
2. Jangan memberikan kalimat pembuka atau penutup.
3. Nama Acara: ambil dari baris "Nama:" sampai sebelum "Jenis Kegiatan". Tulis LENGKAP.
4. Tanggal Acara: dari baris "Waktu Pelaksanaan:", ambil tanggal MULAI saja (buang "s/d ...").
5. Ringkasan: tulis 1-2 kalimat ringkasan isi dokumen.

Format Output (3 baris, tanpa simbol dekorasi):
Nama Acara: [nama lengkap]
Tanggal Acara: [contoh: 2 Agustus 2026]
Ringkasan: [ringkasan singkat]

Teks Dokumen:
"${teksUntukAI}"`,
                stream: false
            }
        });
        // Bersihkan markdown dari output AI
        hasilAI = response.data.response.trim()
            .replace(/\*+/g, '')
            .replace(/=+/g, '')
            .replace(/#{1,6}\s/g, '')
            .trim();
    } catch (e) {
        console.error(`[${entitasPesan}] Gagal ekstraksi AI/Ollama:`, e.message || e);
        await sock.sendMessage(chatId, { text: '⚠️ *Gagal memproses AI.* Pastikan Ollama berjalan di localhost:11434.' });
        return;
    }

    // Fallback: pakai hasil AI kalau regex gagal
    if (namaAcara === 'Tidak diketahui') {
        const barisNama = hasilAI.match(/Nama Acara:\s*(.*)/);
        if (barisNama && barisNama[1].trim()) {
            let namaAI = barisNama[1].trim().replace(/\*+/g, '').trim();
            // Pastikan ada prefix "Webinar" tanpa double
            if (!namaAI.toLowerCase().startsWith('webinar')) {
                namaAI = 'Webinar ' + namaAI;
            }
            namaAcara = namaAI;
        }
        console.log(`[${entitasPesan}] Nama acara (AI fallback): ${namaAcara}`);
    }
    if (tanggalAcara === 'Tidak diketahui') {
        const barisTanggal = hasilAI.match(/Tanggal Acara:\s*(.*)/);
        if (barisTanggal && barisTanggal[1].trim()) {
            tanggalAcara = barisTanggal[1].trim().replace(/\*+/g, '').trim();
        }
        console.log(`[${entitasPesan}] Tanggal acara (AI fallback): ${tanggalAcara}`);
    }

    // LANGKAH 5: Cek status website & simpan ke database
    const cacheFileTeks = entitasPesan === 'PSI' ? CACHE_PSI : CACHE_ARTERIA;
    let kontenWebLokal = fs.existsSync(cacheFileTeks) ? fs.readFileSync(cacheFileTeks, 'utf8') : '';
    const bersihWeb = kontenWebLokal.toLowerCase().replace(/\s+/g, ' ');

    const bersihTgl = tanggalAcara.toLowerCase().replace(/[^a-zA-Z0-9\s]/g, '').trim();
    const kataKunciJudul = namaAcara.split(' ').slice(0, 3).join(' ').toLowerCase().replace(/[^a-zA-Z0-9\s]/g, '').trim();

    const statusAwal = (bersihWeb.includes(bersihTgl) && bersihWeb.includes(kataKunciJudul)) ? "SUDAH MASUK" : "BELUM MASUK";

    const db = bacaDatabase();
    db.push({
        entitas: entitasPesan,
        timestamp: new Date().toISOString(),
        namaFile: namaFile,
        namaAcara: namaAcara,
        tanggalAcara: tanggalAcara,
        statusWebsite: statusAwal
    });
    simpanDatabase(db);

    // Arsipkan entry yang sudah SUDAH MASUK
    arsipkanYangSudahMasuk();

    // LANGKAH 6: Kirim notifikasi hasil
    const ringkasanAI = hasilAI.match(/Ringkasan:\s*(.*)/)?.[1]?.trim().replace(/\*+/g, '').trim() || 'Tidak ada ringkasan';
    const pesanNotifikasi = `🤖 *AI AGENT: BERKAS DITERIMA [${entitasPesan.toUpperCase()}]*\n\n📄 *File:* ${namaFile}\n📋 *Nama Acara:* ${namaAcara}\n📅 *Tanggal Acara:* ${tanggalAcara}\n🌐 *Status Web:* ${statusAwal}\n\n📝 *Ringkasan:*\n${ringkasanAI}\n\n_ID Log: ${msg.key.id.substring(0, 8)}..._`;

    await sock.sendMessage(chatId, { text: pesanNotifikasi }).catch(e => {
        console.error(`[${entitasPesan}] Gagal kirim notifikasi:`, e.message);
    });
}

// =========================================================================
// MAIN: START BAILEYS SOCKET
// =========================================================================
async function mulaiBot() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    sock = makeWASocket({
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
        },
        printQRInTerminal: true,
        browser: ['AI Admin Bot', 'Chrome', '1.0.0'],
        generateHighQualityLinkPreview: false,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('Scan QR Code ini dengan WhatsApp kamu:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
            console.log(`Koneksi terputus. Alasan: ${reason}`);

            if (reason !== DisconnectReason.loggedOut) {
                console.log('Mencoba menghubungkan ulang...');
                // Clear interval lama sebelum reconnect
                if (intervalPemantauan) { clearInterval(intervalPemantauan); intervalPemantauan = null; }
                pemantauanSudahDimulai = false;
                setTimeout(() => mulaiBot(), 3000);
            } else {
                console.log('Logged out! Hapus folder auth/ dan jalankan ulang untuk scan QR baru.');
            }
        }

        if (connection === 'open') {
            console.log('WhatsApp Multi-Group Bot Ready!');
            if (!pemantauanSudahDimulai) {
                pemantauanSudahDimulai = true;
                mulaiPemantauan();
            }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
            if (msg.key.fromMe) continue;

            const chatId = msg.key.remoteJid;
            const teksPesan = ambilTeksPesan(msg);

            // Command: !belum
            if (teksPesan.toLowerCase() === '!belum') {
                const entitasTarget = chatId === GRUP_PSI ? 'PSI' : (chatId === GRUP_ARTERIA ? 'Arteria' : null);
                if (!entitasTarget) continue;

                try {
                    const db = bacaDatabase();
                    const daftarBelum = db.filter(item => item.entitas === entitasTarget && item.statusWebsite.includes('BELUM MASUK'));
                    daftarBelum.sort((a, b) => parseTanggalIndo(a.tanggalAcara) - parseTanggalIndo(b.tanggalAcara));

                    if (daftarBelum.length === 0) {
                        await sock.sendMessage(chatId, { text: `✅ *LAPORAN TRACKER ${entitasTarget.toUpperCase()}:*\nMantap! Semua berkas PDF entitas ini sudah berstatus masuk di website resmi.` });
                        continue;
                    }

                    let teksLaporan = `📋 *BERKAS BELUM MASUK WEB ${entitasTarget.toUpperCase()} (${daftarBelum.length} File):*\n=========================\n`;
                    daftarBelum.forEach((item, index) => {
                        // Ambil nama lengkap dari file sebagai fallback (filename selalu lengkap)
                        const namaDariFile = item.namaFile.replace(/\.pdf$/i, '').split(/[\s-]+/).slice(2).join(' ');
                        // Pakai namaAcara kalau unik, pakai namaFile kalau terlalu pendek/duplikat
                        const namaTampil = item.namaAcara.length > namaDariFile.length ? item.namaAcara : namaDariFile;
                        teksLaporan += `\n${index + 1}. 📌 *${namaTampil}*\n   📅 Tanggal: ${item.tanggalAcara}\n   -------------------------`;
                    });
                    await sock.sendMessage(chatId, { text: teksLaporan });
                } catch (e) {
                    await sock.sendMessage(chatId, { text: '❌ Gagal memuat database.' });
                }
                continue;
            }

            // Command: !sudah
            if (teksPesan.toLowerCase() === '!sudah') {
                const entitasTarget = chatId === GRUP_PSI ? 'PSI' : (chatId === GRUP_ARTERIA ? 'Arteria' : null);
                if (!entitasTarget) continue;

                const urlWeb = entitasTarget === 'PSI' ? URL_PSI : URL_ARTERIA;

                try {
                    // Gabungkan data dari database.json (SUDAH MASUK) + archive.json (sudah diarsip)
                    let daftarSudah = [];
                    try {
                        const db = bacaDatabase();
                        daftarSudah.push(...db.filter(item => item.entitas === entitasTarget && item.statusWebsite.includes('SUDAH MASUK')));
                    } catch (_) {}
                    try {
                        const arsip = bacaArsip();
                        daftarSudah.push(...arsip.filter(item => item.entitas === entitasTarget));
                    } catch (_) {}

                    // Sort by date (nearest first)
                    daftarSudah.sort((a, b) => parseTanggalIndo(a.tanggalAcara) - parseTanggalIndo(b.tanggalAcara));

                    if (daftarSudah.length === 0) {
                        await sock.sendMessage(chatId, { text: `Belum ada berkas yang terdeteksi masuk ke website ${entitasTarget}.` });
                        continue;
                    }

                    let teksLaporan = `✅ *BERKAS SUDAH MASUK WEB ${entitasTarget.toUpperCase()} (${daftarSudah.length} File):*\n`;
                    daftarSudah.forEach((item, index) => {
                        const namaDariFile = item.namaFile.replace(/\.pdf$/i, '').split(/[\s-]+/).slice(2).join(' ');
                        const namaTampil = item.namaAcara.length > namaDariFile.length ? item.namaAcara : namaDariFile;
                        teksLaporan += `\n${index + 1}. ${namaTampil}\nsudah masuk web\n🔗 ${urlWeb}\n`;
                    });
                    await sock.sendMessage(chatId, { text: teksLaporan });
                } catch (e) {
                    await sock.sendMessage(chatId, { text: '❌ Gagal memuat data.' });
                }
                continue;
            }

            // Dokumen PDF
            if (apakahAdaDokumen(msg)) {
                const info = ambilInfoDokumen(msg);
                if (info && info.fileName.toLowerCase().includes('.pdf')) {
                    await prosesDokumenPDF(msg);
                }
            }
        }
    });
}

mulaiBot();
