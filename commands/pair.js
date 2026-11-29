const axios = require('axios');

const BASE = 'https://harley-md-pair.onrender.com'; 
const active = new Set();
const cooldown = new Map();
const MAX_ACTIVE = 5;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const privateJid = jid => /^\d+(?::\d+)?@(s\.whatsapp\.net|lid)$/.test(jid || '');

function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(label + ' timed out')), ms);
        })
    ]).finally(() => clearTimeout(timer));
}

async function sendPairingCode(sock, chatId, message, number, code) {
    const formattedNumber = '+' + number;
    const text =
        '*🔑 HARLEY-MD | PAIRING CODE GENERATED*\n\n' +
        '• *Number:* ' + formattedNumber + '\n' +
        '• *Code:* `' + code + '`\n\n' +
        '📋 Open WhatsApp → Linked Devices → Link a Device → Link with phone number instead.\n\n' +
        '_Enter the code above to complete pairing._\n\n' +
        '> *Harley-MD*';

    await withTimeout(
        sock.sendMessage(chatId, { text }, { quoted: message }),
        20000,
        'Code delivery'
    );
}

async function sendOptionalCopyButton(sock, chatId, code) {
    const { generateWAMessageFromContent, proto } = await import('@whiskeysockets/baileys');

    const interactive = proto.Message.InteractiveMessage.create({
        header: { title: 'HARLEY-MD | PAIRING', hasMediaAttachment: false },
        body: { text: 'Tap below to copy your pairing code.' },
        footer: { text: 'Keep your pairing code private.' },
        nativeFlowMessage: {
            messageVersion: 1,
            buttons: [{
                name: 'cta_copy',
                buttonParamsJson: JSON.stringify({
                    display_text: 'Copy Code',
                    copy_code: code
                })
            }]
        }
    });

    const outgoing = generateWAMessageFromContent(chatId, {
        viewOnceMessage: {
            message: {
                messageContextInfo: {
                    deviceListMetadata: {},
                    deviceListMetadataVersion: 2
                },
                interactiveMessage: interactive
            }
        }
    }, { userJid: sock.user.id });

    await sock.relayMessage(chatId, outgoing.message, {
        messageId: outgoing.key.id,
        additionalNodes: [{
            tag: 'biz',
            attrs: {},
            content: [{
                tag: 'interactive',
                attrs: { type: 'native_flow', v: '1' },
                content: [{
                    tag: 'native_flow',
                    attrs: { name: 'cta_copy', v: '1' }
                }]
            }]
        }]
    });
}

async function waitForSession(sock, chatId, id) {
    const url = BASE + '/session/' + id;
    const deadline = Date.now() + 16 * 60 * 1000;

    while (Date.now() < deadline) {
        await sleep(5000);

        let status;
        try {
            const response = await axios.get(url, {
                timeout: 20000,
                maxRedirects: 0
            });
            status = response.data?.status;
        } catch {
            continue;
        }

        if (status === 'failed' || status === 'not_found') {
            await sock.sendMessage(chatId, {
                text: '❌ Pairing expired or failed. Send `.pair YOUR_NUMBER` to try again.'
            });
            return;
        }

        if (status !== 'ready') continue;

        const response = await axios.get(url + '/fetch', {
            timeout: 30000,
            maxRedirects: 0,
            maxContentLength: 16 * 1024 * 1024
        });

        const session = response.data?.session;

        if (
            response.data?.status !== 'ready' ||
            typeof session !== 'string' ||
            !session.startsWith('HARLEY-MD:~')
        ) {
            throw new Error('Session unavailable or invalid');
        }

        await sock.sendMessage(chatId, {
            document: Buffer.from(session, 'utf8'),
            mimetype: 'text/plain',
            fileName: 'Harley-MD-Session.txt',
            caption:
                '*✅ HARLEY-MD | SESSION READY*\n\n' +
                'Your session file is ready. Use it on a trusted bot host.\n' +
                '🔒 Keep this file private.\n\n' +
                '_Harley-MD • Pairing complete_'
        });

        return;
    }

    await sock.sendMessage(chatId, {
        text: '⌛ Pairing timed out. If your WhatsApp linked successfully but you did not receive your session, try `.pair YOUR_NUMBER` again.'
    });
}

async function pairCommand(sock, chatId, message, args = '') {
    const reply = text => sock.sendMessage(
        chatId,
        { text },
        { quoted: message }
    );

    if (!privateJid(chatId)) {
        return reply('🔒 Please use `.pair` in a private chat with the bot. Pairing codes are never sent to groups.');
    }

    const number = String(args).replace(/[^0-9]/g, '');

    if (!/^[1-9]\d{6,14}$/.test(number)) {
        return reply(
            '*🔑 HARLEY-MD PAIRING*\n\n' +
            'Please provide your WhatsApp number with its country code.\n\n' +
            '*Example:* `.pair 254702526084`\n\n' +
            '_Do not include the + sign or spaces._'
        );
    }

    const now = Date.now();

    for (const [n, until] of cooldown) {
        if (until <= now) cooldown.delete(n);
    }

    if (active.has(number)) {
        return reply('⏳ A pairing request is already active for this number. Please finish it or wait for it to expire.');
    }

    if (cooldown.has(number)) {
        return reply('⏳ Please wait a minute before requesting another pairing code for this number.');
    }

    if (active.size >= MAX_ACTIVE) {
        return reply('⚠️ The pairing service is busy. Please try again shortly.');
    }

    active.add(number);
    cooldown.set(number, now + 60000);

    let background = false;

    try {
        const response = await withTimeout(
            axios.get(BASE + '/code', {
                params: {
                    number,
                    followChannel: '1'
                },
                timeout: 90000,
                maxRedirects: 0
            }),
            95000,
            'Pairing API'
        );

        const { id, code } = response.data || {};

        if (
            typeof id !== 'string' ||
            !/^[a-f0-9]{64}$/.test(id) ||
            typeof code !== 'string' ||
            !/^[A-Z0-9]{4}-?[A-Z0-9]{4}$/i.test(code)
        ) {
            throw new Error('Invalid pairing response');
        }

        await sendPairingCode(sock, chatId, message, number, code);

        void withTimeout(
            sendOptionalCopyButton(sock, chatId, code),
            8000,
            'Copy button'
        ).catch(() => {
            console.warn('[PAIR] Optional copy button unavailable; text code already sent');
        });

        background = true;

        void waitForSession(sock, chatId, id)
            .catch(async () => {
                console.warn('[PAIR] Session retrieval or delivery failed');
                try {
                    await sock.sendMessage(chatId, {
                        text: '⚠️ Session delivery failed. If your WhatsApp device linked successfully, please try pairing again.'
                    });
                } catch {}
            })
            .finally(() => active.delete(number));

    } catch (error) {
        console.warn(
            '[PAIR] Pairing request failed:',
            error?.response?.status
                ? 'HTTP ' + error.response.status
                : error?.message || 'Request or delivery failed'
        );

        await reply('❌ Could not generate a pairing code. Please try again later.');
    } finally {
        if (!background) active.delete(number);
    }
}

module.exports = pairCommand;
