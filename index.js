const memberGreetings = require('./lib/memberGreetings'); 
const botMode = require('./lib/botMode');
const automation = require('./commands/automation');
const groupManagement = require('./commands/groupManagement'); 
/**
 * Harley-Bot - A WhatsApp Bot
 * Copyright (c) 2026 Elvis
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the MIT License.
 * 
 * Credits:
 * - Baileys Library by @adiwajshing
 * - Pair Code implementation inspired by TechGod143 & DGXEON
 */
require('./settings')
const { Boom } = require('@hapi/boom')
require('dotenv').config();
const { importSession } = require('./session-import');
const { createSessionSync } = require('./session-sync');
const { startDailyGreetings, stopDailyGreetings } = require('./lib/dailyGreetings');
const { startUpdateNotifier, stopUpdateNotifier } = require('./lib/updateNotifier');
const fs = require('fs')
const chalk = require('chalk')
const FileType = require('file-type')
const path = require('path')
const axios = require('axios')
const { handleMessages, handleGroupParticipantUpdate, handleStatus } = require('./main');
const { handleAntibotDetection } = require('./commands/antibot');
const PhoneNumber = require('awesome-phonenumber')
const { imageToWebp, videoToWebp, writeExifImg, writeExifVid } = require('./lib/exif')
const { smsg, isUrl, generateMessageTag, getBuffer, getSizeMedia, fetch, await, sleep, reSize } = require('./lib/myfunc')
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    generateForwardMessageContent,
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    generateMessageID,
    downloadContentFromMessage,
    jidDecode,
    proto,
    jidNormalizedUser,
    makeCacheableSignalKeyStore,
    delay
} = require("@whiskeysockets/baileys")
const NodeCache = require("node-cache")
// Using a lightweight persisted store instead of makeInMemoryStore (compat across versions)
const pino = require("pino")
const readline = require("readline")
const { parsePhoneNumber } = require("libphonenumber-js")
const { PHONENUMBER_MCC } = require('@whiskeysockets/baileys/lib/Utils/generics')
const { rmSync, existsSync } = require('fs')
const { join } = require('path')

// Import lightweight store
const store = require('./lib/lightweight_store')

// Initialize store
store.readFromFile()
const settings = require('./settings')
const storeWriteTimer = setInterval(() => store.writeToFile(), settings.storeWriteInterval || 10000)

// Memory optimization - Force garbage collection if available
const garbageCollectionTimer = setInterval(() => {
    if (global.gc) {
        global.gc()
        console.log('Garbage collection completed')
    }
}, 60_000) // every 1 minute

// Memory monitoring - Restart if RAM gets too high
const memoryMonitorTimer = setInterval(() => {
    const used = process.memoryUsage().rss / 1024 / 1024
    if (used > 400) {
        console.log('RAM too high (>400MB). Starting graceful shutdown...')
        void shutdownBot('memory threshold', 1)
    }
}, 30_000) // check every 30 seconds

let phoneNumber = process.env.BOT_OWNER_NUMBER || '';
let owner = JSON.parse(fs.readFileSync('./data/owner.json'))

global.botname = "Harley-MD"
global.themeemoji = "•"
const importedMode = Boolean(process.env.SESSION_ID?.trim());
const pairingCode = !importedMode && process.argv.includes('--pairing-code');
const useMobile = process.argv.includes("--mobile")

// Only create readline interface if we're in an interactive environment
const rl = process.stdin.isTTY ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null
const question = (text) => {
    if (rl) {
        return new Promise((resolve) => rl.question(text, resolve))
    } else {
        // In non-interactive environment, use ownerNumber from settings
        return Promise.resolve(settings.ownerNumber || phoneNumber)
    }
}


let activeSocket = null;
let starting = false;
let reconnectTimer = null;
let halted = false;
let shuttingDown = false;
let shutdownPromise = null;
let activeSessionSync = null;
let pairingTimer = null;
async function shutdownBot(reason, exitCode = 0) {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
        console.log(`[SHUTDOWN] ${reason}. Starting graceful shutdown.`);
        shuttingDown = true;
        halted = true;

        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;

        if (pairingTimer) clearTimeout(pairingTimer);
        pairingTimer = null;

        clearInterval(storeWriteTimer);
        clearInterval(garbageCollectionTimer);
        clearInterval(memoryMonitorTimer);

        while (starting) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        const socket = activeSocket;
        activeSocket = null;

        stopDailyGreetings(socket);
        stopUpdateNotifier(socket);
        groupManagement.stop(socket);
        memberGreetings.stop(socket);
        automation.stop(socket);

        try {
            socket?.end(undefined);
        } catch (error) {
            console.warn('[SHUTDOWN] Socket close warning:', error.message);
        }

        try {
            if (activeSessionSync) {
                await activeSessionSync.flush();
                console.log('[SHUTDOWN] Latest session synchronized.');
            }
        } catch (error) {
            console.error('[SHUTDOWN] Session synchronization failed:', error.message);
            exitCode = 1;
        } finally {
            activeSessionSync?.stop();
            activeSessionSync = null;
        }

        try { rl?.close(); } catch {}

        console.log('[SHUTDOWN] Shutdown complete.');
        process.exit(exitCode);
    })();

    return shutdownPromise;
}
function scheduleReconnect() {
    if (halted || shuttingDown || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (halted || starting || activeSocket) return;
        void startXeonBotInc();
    }, 5000);
}
async function startXeonBotInc() {
    if (halted || starting || activeSocket) return;
    starting = true;
    let sessionSync = null;
    try {
        await importSession();
        let { version, isLatest } = await fetchLatestBaileysVersion()
        const { state, saveCreds } = await useMultiFileAuthState(`./session`)
        sessionSync = createSessionSync({
            state,
            saveCreds,
            sessionId: process.env.SESSION_ID
        });
        activeSessionSync = sessionSync;
        console.log('[SESSION SYNC] Automatic session backup initialized.');

        if (shuttingDown) {
            await sessionSync.flush();
            sessionSync.stop();
            activeSessionSync = null;
            return;
        }
        const persistCreds = sessionSync ? sessionSync.saveCreds : saveCreds;
        if (importedMode && state.creds.registered !== true) throw new Error('Imported credentials are not registered. Generate a fresh SESSION_ID.');
        const msgRetryCounterCache = new NodeCache()

        const XeonBotInc = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: !pairingCode,
            browser: ["Ubuntu", "Chrome", "20.0.04"],
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "fatal" }).child({ level: "fatal" })),
            },
            markOnlineOnConnect: true,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false,
            getMessage: async (key) => {
                let jid = jidNormalizedUser(key.remoteJid)
                let msg = await store.loadMessage(jid, key.id)
                return msg?.message || ""
            },
            msgRetryCounterCache,
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 10000,
        })

        botMode.install(XeonBotInc);
        activeSocket = XeonBotInc;
        let connected = false;
        // Save credentials when they update
        XeonBotInc.ev.on('creds.update', () => {
            if (activeSocket !== XeonBotInc) return;
            void persistCreds().catch(error => console.error('Credential save failed:', error.message));
        })

    store.bind(XeonBotInc.ev)

    // Message handling
    XeonBotInc.ev.on('messages.upsert', async chatUpdate => {
        try {
                        const diagnosticStatusMessages = Array.isArray(chatUpdate?.messages)
                ? chatUpdate.messages.filter(message =>
                    message?.key?.remoteJid === 'status@broadcast'
                )
                : [];

            if (diagnosticStatusMessages.length) {
                console.log('[AutoStatus Diagnostic] Baileys emitted status event', {
                    eventType: chatUpdate?.type || 'unknown',
                    statusCount: diagnosticStatusMessages.length,
                    connected,
                    activeSocketMatches: activeSocket === XeonBotInc
                });
            }if (activeSocket !== XeonBotInc || !connected) return;

            const statusMessages = (chatUpdate.messages || []).filter(message =>
                message?.key?.remoteJid === 'status@broadcast' &&
                message?.key?.id &&
                message?.message
            );

            if (statusMessages.length) {
                await handleStatus(XeonBotInc, {
                    ...chatUpdate,
                    messages: statusMessages
                });
            }

            const mek = chatUpdate.messages?.[0];
            if (!mek?.message || !mek.key?.id) return;

            mek.message = (Object.keys(mek.message)[0] === 'ephemeralMessage')
                ? mek.message.ephemeralMessage.message
                : mek.message;

            if (mek.key.remoteJid === 'status@broadcast') return;

            const mode = botMode.read();
            if (!botMode.allowsChat(mode,mek.key.remoteJid) && !(mode === 'groups' && mek.key.fromMe && botMode.self(XeonBotInc,mek.key.remoteJid))) return;
            // Antibot must run before BAE5 drop -- those IDs are exactly other Baileys bots
            if (mek.key?.remoteJid?.endsWith('@g.us') && !mek.key.fromMe) {
                try {
                    await handleAntibotDetection(XeonBotInc, mek)
                } catch (abErr) {
                    console.error('[antibot] upsert hook:', abErr?.message || abErr)
                }
            }
            if (mek.key.id.startsWith('BAE5') && mek.key.id.length === 16) return

            // Clear message retry cache to prevent memory bloat
            if (XeonBotInc?.msgRetryCounterCache) {
                XeonBotInc.msgRetryCounterCache.clear()
            }

            try {
                await handleMessages(XeonBotInc, chatUpdate, true)
            } catch (err) {
                console.error("Error in handleMessages:", err)
                // Only try to send error message if we have a valid chatId
                if (mek.key && mek.key.remoteJid) {
                    await XeonBotInc.sendMessage(mek.key.remoteJid, {
                        text: '[ERROR] An error occurred while processing your message.',
                        contextInfo: {
                            forwardingScore: 1,
                            isForwarded: true,
                            forwardedNewsletterMessageInfo: {
                                newsletterJid: '120363432540825616@newsletter',
                                newsletterName: 'Harley-MD',
                                serverMessageId: -1
                            }
                        }
                    }).catch(console.error);
                }
            }
        } catch (err) {
            console.error("Error in messages.upsert:", err)
        }
    })

    // Add these event handlers for better functionality
    XeonBotInc.decodeJid = (jid) => {
        if (!jid) return jid
        if (/:\d+@/gi.test(jid)) {
            let decode = jidDecode(jid) || {}
            return decode.user && decode.server && decode.user + '@' + decode.server || jid
        } else return jid
    }

    XeonBotInc.ev.on('contacts.update', update => {
        for (let contact of update) {
            let id = XeonBotInc.decodeJid(contact.id)
            if (store && store.contacts) store.contacts[id] = { id, name: contact.notify }
        }
    })

    XeonBotInc.getName = (jid, withoutContact = false) => {
        id = XeonBotInc.decodeJid(jid)
        withoutContact = XeonBotInc.withoutContact || withoutContact
        let v
        if (id.endsWith("@g.us")) return new Promise(async (resolve) => {
            v = store.contacts[id] || {}
            if (!(v.name || v.subject)) v = XeonBotInc.groupMetadata(id) || {}
            resolve(v.name || v.subject || PhoneNumber('+' + id.replace('@s.whatsapp.net', '')).getNumber('international'))
        })
        else v = id === '0@s.whatsapp.net' ? {
            id,
            name: 'WhatsApp'
        } : id === XeonBotInc.decodeJid(XeonBotInc.user.id) ?
            XeonBotInc.user :
            (store.contacts[id] || {})
        return (withoutContact ? '' : v.name) || v.subject || v.verifiedName || PhoneNumber('+' + jid.replace('@s.whatsapp.net', '')).getNumber('international')
    }

    XeonBotInc.public = true

    XeonBotInc.serializeM = (m) => smsg(XeonBotInc, m, store)

    // Handle pairing code
    if (pairingCode && !XeonBotInc.authState.creds.registered) {
        if (useMobile) throw new Error('Cannot use pairing code with mobile api')

        let phoneNumber
        if (!!global.phoneNumber) {
            phoneNumber = global.phoneNumber
        } else {
            phoneNumber = await question(chalk.bgBlack(chalk.greenBright(`Please type your WhatsApp number\nFormat: 254702526084 (without + or spaces) : `)))
        }

        // Clean the phone number - remove any non-digit characters
        phoneNumber = phoneNumber.replace(/[^0-9]/g, '')

        // Validate the phone number using awesome-phonenumber
        const pn = require('awesome-phonenumber');
        if (!pn('+' + phoneNumber).isValid()) {
            console.log(chalk.red('Invalid phone number. Please enter your full international number (e.g., 254702526084 for Kenya, 447911123456 for UK, etc.) without + or spaces.'));
            process.exit(1);
        }

        pairingTimer = setTimeout(async () => {
            if (activeSocket !== XeonBotInc || connected || XeonBotInc.authState.creds.registered) return;
            try {
                let code = await XeonBotInc.requestPairingCode(phoneNumber)
                code = code?.match(/.{1,4}/g)?.join("-") || code
                console.log(chalk.black(chalk.bgGreen(`Your Pairing Code : `)), chalk.black(chalk.white(code)))
                console.log(chalk.yellow(`\nPlease enter this code in your WhatsApp app:\n1. Open WhatsApp\n2. Go to Settings > Linked Devices\n3. Tap "Link a Device"\n4. Enter the code shown above`))
            } catch (error) {
                console.error('Error requesting pairing code:', error)
                console.log(chalk.red('Failed to get pairing code. Please check your phone number and try again.'))
            }
        }, 3000)
    }

    // Connection handling
    XeonBotInc.ev.on('connection.update', async (s) => {
        if (activeSocket !== XeonBotInc) return;
        const { connection, lastDisconnect, qr } = s
        
        if (qr) {
            console.log(chalk.yellow('📱 QR Code generated. Please scan with WhatsApp.'))
        }
        
        if (connection === 'connecting') {
            console.log(chalk.yellow('🔄 Connecting to WhatsApp...'))
        }
        
        if (connection == "open") {
            if (connected) return;
            connected = true;
            startDailyGreetings(XeonBotInc);
            startUpdateNotifier(XeonBotInc);
            groupManagement.start(XeonBotInc);
            memberGreetings.start(XeonBotInc);
            automation.start(XeonBotInc);
            clearTimeout(pairingTimer);
            console.log(chalk.magenta(` `))
            console.log(chalk.yellow('Connected to => ' + JSON.stringify(XeonBotInc.user, null, 2)))

            try {
                const botNumber = XeonBotInc.user.id.split(':')[0] + '@s.whatsapp.net';
                await XeonBotInc.sendMessage(botNumber, {
                    text: `╭━━━〔 ⚡ HARLEY-MD 〕━━━╮\n\n✅ *Bot Connected Successfully!*\n\n🕒 Time: ${new Date().toLocaleString()}\n🟢 Status: Online and Ready!\n\n📢 Make sure to join our channel!\n\n╰━━━━━━━━━━━━━━━━━━━━╯`,
                    contextInfo: {
                        forwardingScore: 1,
                        isForwarded: true,
                        forwardedNewsletterMessageInfo: {
                            newsletterJid: '120363432540825616@newsletter',
                            newsletterName: 'Harley-MD',
                            serverMessageId: -1
                        }
                    }
                });
            } catch (error) {
                console.error('Error sending connection message:', error.message)
            }

            await delay(1999)
            if (activeSocket !== XeonBotInc || !connected) return;
            console.log(chalk.cyan('\n╔══════════════════════════════════╗'))
            console.log(chalk.cyan('║   ⚡ 𝐇𝐀𝐑𝐋𝐄𝐘-𝐌𝐃 𝐂𝐎𝐑𝐄'))
            console.log(chalk.cyan('╠══════════════════════════════════╣'))
            console.log(chalk.green('║ [✓] WHATSAPP SESSION'))
            console.log(chalk.green('║ [✓] CONNECTION ESTABLISHED'))
            console.log(chalk.green('║ [✓] BOT ENGINE INITIALIZED'))
            console.log(chalk.green('║ [✓] SERVICES LOADED'))
            console.log(chalk.cyan('╠══════════════════════════════════╣'))
            console.log(chalk.magenta('║ 𝐎𝐖𝐍𝐄𝐑    :: Elvis'))
            console.log(chalk.magenta('║ 𝐘𝐎𝐔𝐓𝐔𝐁𝐄  :: Elvis'))
            console.log(chalk.magenta('║ 𝐆𝐈𝐓𝐇𝐔𝐁   :: elvismaina2005'))
            console.log(chalk.magenta('║ 𝐖𝐇𝐀𝐓𝐒𝐀𝐏𝐏 :: ' + owner))
            console.log(chalk.magenta('║ 𝐕𝐄𝐑𝐒𝐈𝐎𝐍  :: ' + settings.version))
            console.log(chalk.cyan('╠══════════════════════════════════╣'))
            console.log(chalk.yellow('║  🔥 POWERED BY HARLEY-MD'))
            console.log(chalk.cyan('╚══════════════════════════════════╝\n'))
        }
        
        if (connection === 'close') {
            const wasConnected = connected;
            connected = false;
            stopDailyGreetings(XeonBotInc);
            stopUpdateNotifier(XeonBotInc);
            groupManagement.stop(XeonBotInc);
            memberGreetings.stop(XeonBotInc);
            automation.stop(XeonBotInc);
            clearTimeout(pairingTimer);
            activeSocket = null;
            msgRetryCounterCache.close();
            const disconnectError = lastDisconnect?.error;
            const statusCode = disconnectError?.output?.statusCode;
            const errMsg = String(disconnectError?.message || '');

            const disconnectDiagnostic = {
                timestamp: new Date().toISOString(),
                statusCode: statusCode ?? null,
                errorName: disconnectError?.name ?? null,
                message: errMsg.slice(0, 500),
                wasConnected,
                boomError: disconnectError?.isBoom ?? null
            };

            console.warn(
                '[DISCONNECT DIAGNOSTIC]',
                JSON.stringify(disconnectDiagnostic, null, 2)
            );
            const terminal = [401, 403, 411, 440, 500, DisconnectReason.loggedOut, DisconnectReason.connectionReplaced].includes(statusCode) || /conflict|replaced/i.test(errMsg);
            console.log(`Connection closed (status ${statusCode ?? 'unknown'}).`);
            if (shuttingDown) return;

            if (terminal) {
                sessionSync?.stop();
                if (activeSessionSync === sessionSync) activeSessionSync = null;
                halted = true;
                console.error('Authentication or session conflict. Session preserved. Stop the bot and check Linked Devices before restarting.');
                return;
            }

            if (sessionSync) {
                try {
                    await sessionSync.flush();
                } catch (error) {
                    halted = true;
                    console.error('[SESSION SYNC] Final disconnect sync failed. Automatic restart halted to protect authentication data:', error.message);
                    return;
                } finally {
                    sessionSync.stop();
                    if (activeSessionSync === sessionSync) activeSessionSync = null;
                }
            }

            scheduleReconnect();
        }

    })

    // Track recently-notified callers to avoid spamming messages
    const antiCallNotified = new Set();

    // Anticall handler: block callers when enabled
    XeonBotInc.ev.on('call', async (calls) => {
        try {
            const { readState: readAnticallState } = require('./commands/anticall');
            const state = readAnticallState();
            if (!state.enabled) return;
            for (const call of calls) {
                const callerJid = call.from || call.peerJid || call.chatId;
                if (!callerJid || !botMode.allowsChat(botMode.read(),callerJid) || (botMode.read() === 'dms' && (call.isGroup || botMode.group(call.chatId)))) continue;
                try {
                    // First: attempt to reject the call if supported
                    try {
                        if (typeof XeonBotInc.rejectCall === 'function' && call.id) {
                            await XeonBotInc.rejectCall(call.id, callerJid);
                        } else if (typeof XeonBotInc.sendCallOfferAck === 'function' && call.id) {
                            await XeonBotInc.sendCallOfferAck(call.id, callerJid, 'reject');
                        }
                    } catch {}

                    // Notify the caller only once within a short window
                    if (!antiCallNotified.has(callerJid)) {
                        antiCallNotified.add(callerJid);
                        setTimeout(() => antiCallNotified.delete(callerJid), 60000);
                        await XeonBotInc.sendMessage(callerJid, { text: '[ANTICALL] Anticall is enabled. Your call was rejected and you will be blocked.' });
                    }
                } catch {}
                // Then: block after a short delay to ensure rejection and message are processed
                setTimeout(async () => {
                    try { await XeonBotInc.updateBlockStatus(callerJid, 'block'); } catch {}
                }, 800);
            }
        } catch (e) {
            // ignore
        }
    });

    XeonBotInc.ev.on('group-participants.update', async (update) => {
        if (activeSocket === XeonBotInc && connected) await handleGroupParticipantUpdate(XeonBotInc, update);
    });


    return XeonBotInc
    } catch (error) {
        sessionSync?.stop();
        if (activeSessionSync === sessionSync) activeSessionSync = null;
        const message = String(error?.message || error);
        const permanent = /Invalid Harley-MD session prefix|Invalid session payload|Invalid session format|Invalid session file|Invalid session JSON file|Session credentials are not registered|Session credentials are incomplete|Imported credentials are not registered/.test(message);
        if (permanent) halted = true;
        const socket = activeSocket;
        stopDailyGreetings(socket);
        stopUpdateNotifier(socket);
        groupManagement.stop(socket);
        memberGreetings.stop(socket);
        automation.stop(socket);
        activeSocket = null;
        try { socket?.end(undefined); } catch {}
        if (permanent) {
            console.error('Startup halted. Check session configuration:', message);
        } else {
            console.error('Startup failed. Automatic retry scheduled:', message);
            scheduleReconnect();
        }
    } finally {
        starting = false;
    }
}


// Start the bot with error handling
startXeonBotInc().catch(error => {
    console.error('Fatal error:', error)
    process.exit(1)
})
process.on('SIGTERM', () => {
    void shutdownBot('SIGTERM');
});

process.on('SIGINT', () => {
    void shutdownBot('SIGINT');
});
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err)
})

process.on('unhandledRejection', (err) => {
    console.error('Unhandled Rejection:', err)
})

// Restart the process explicitly after editing files.
