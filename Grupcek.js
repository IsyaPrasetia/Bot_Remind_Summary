const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const fs = require('fs');

async function mulaiGrupCek() {
    const { state, saveCreds } = await useMultiFileAuthState('./auth');

    const sock = makeWASocket({
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
        },
        printQRInTerminal: true,
        browser: ['GrupCek', 'Chrome', '1.0.0'],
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
            if (reason !== DisconnectReason.loggedOut) {
                console.log('Mencoba menghubungkan ulang...');
                setTimeout(() => mulaiGrupCek(), 3000);
            }
        }

        if (connection === 'open') {
            console.log('Client is ready!');
            console.log('\nDaftar Grup Kamu:');

            // Baileys: get from store or fetch via groupFetchAllParticipating
            const groupMetadata = await sock.groupFetchAllParticipating();
            const groups = Object.values(groupMetadata);

            groups.forEach(group => {
                console.log(`- ${group.subject} (ID: ${group.id})`);
            });

            console.log('\nSelesai. Tutup program ini.');
            process.exit(0);
        }
    });
}

mulaiGrupCek();
