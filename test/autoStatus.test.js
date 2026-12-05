const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harley-autostatus-'));
const configPath = path.join(tempDir, 'autoStatus.json');

process.env.HARLEY_AUTOSTATUS_CONFIG_PATH = configPath;

const { handleStatusUpdate } = require('../commands/autostatus');

function setConfig(config) {
    fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');
}

function makeStatus(id = 'STATUS-TEST-1') {
    return {
        key: {
            remoteJid: 'status@broadcast',
            participant: '254700000001@s.whatsapp.net',
            id,
            fromMe: false
        },
        message: {
            imageMessage: {
                mimetype: 'image/jpeg'
            }
        }
    };
}

test('viewing-only mode reads a status without reacting', async () => {
    setConfig({ enabled: true, reactOn: false, emojis: ['💚'] });

    let reads = 0;
    let reactions = 0;

    await handleStatusUpdate({
        readMessages: async () => { reads++; },
        relayMessage: async () => { reactions++; }
    }, makeStatus('VIEW-ONLY'));

    assert.equal(reads, 1);
    assert.equal(reactions, 0);
});

test('reaction-only mode reacts to captionless image statuses', async () => {
    setConfig({ enabled: false, reactOn: true, emojis: ['💚'] });

    let reads = 0;
    const sent = [];

    await handleStatusUpdate({
        readMessages: async () => { reads++; },
        relayMessage: async (...args) => { sent.push(args); }
    }, makeStatus('REACTION-ONLY'));

    assert.equal(reads, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], 'status@broadcast');
    assert.equal(sent[0][1].reactionMessage.text, '💚');
    assert.equal(sent[0][1].reactionMessage.key.id, 'REACTION-ONLY');
    assert.deepEqual(sent[0][2].statusJidList, [
        '254700000001@s.whatsapp.net'
    ]);
});

test('a viewing failure does not prevent an enabled reaction', async () => {
    setConfig({ enabled: true, reactOn: true, emojis: ['🔥'] });

    let reactions = 0;

    await handleStatusUpdate({
        readMessages: async () => {
            throw new Error('simulated read failure');
        },
        relayMessage: async () => { reactions++; }
    }, makeStatus('READ-FAILURE'));

    assert.equal(reactions, 1);
});

test('a failed reaction does not reject status handling', async () => {
    setConfig({ enabled: false, reactOn: true, emojis: ['💚'] });

    await assert.doesNotReject(() => handleStatusUpdate({
        relayMessage: async () => {
            throw new Error('simulated reaction failure');
        }
    }, makeStatus('REACTION-FAILURE')));
});

test('concurrent duplicate events are processed only once', async () => {
    setConfig({ enabled: true, reactOn: true, emojis: ['💚'] });

    let reads = 0;
    let reactions = 0;
    let releaseRead;

    const pendingRead = new Promise(resolve => {
        releaseRead = resolve;
    });

    const sock = {
        readMessages: async () => {
            reads++;
            await pendingRead;
        },
        relayMessage: async () => { reactions++; }
    };

    const status = makeStatus('DUPLICATE-STATUS');
    const first = handleStatusUpdate(sock, status);
    const second = handleStatusUpdate(sock, status);

    await new Promise(resolve => setTimeout(resolve, 1100));
    releaseRead();

    await Promise.all([first, second]);

    assert.equal(reads, 1);
    assert.equal(reactions, 1);
});


test('reaction is skipped when the status author JID is missing', async () => {
    setConfig({ enabled: false, reactOn: true, emojis: ['❤️'] });

    let reactions = 0;
    const status = makeStatus('MISSING-AUTHOR');
    delete status.key.participant;

    await handleStatusUpdate({
        relayMessage: async () => { reactions++; }
    }, status);

    assert.equal(reactions, 0);
});

test('failed viewing can be retried without repeating a successful reaction', async () => {
    setConfig({ enabled: true, reactOn: true, emojis: ['🔥'] });

    let reads = 0;
    let reactions = 0;

    const sock = {
        readMessages: async () => {
            reads++;
            if (reads === 1) throw new Error('temporary read failure');
        },
        relayMessage: async () => { reactions++; }
    };

    const status = makeStatus('RETRY-VIEW');

    await handleStatusUpdate(sock, status);
    await handleStatusUpdate(sock, status);

    assert.equal(reads, 2);
    assert.equal(reactions, 1);
});

test('failed reaction can be retried without repeating successful viewing', async () => {
    setConfig({ enabled: true, reactOn: true, emojis: ['❤️'] });

    let reads = 0;
    let reactions = 0;

    const sock = {
        readMessages: async () => { reads++; },
        relayMessage: async () => {
            reactions++;
            if (reactions === 1) throw new Error('temporary reaction failure');
        }
    };

    const status = makeStatus('RETRY-REACTION');

    await handleStatusUpdate(sock, status);
    await handleStatusUpdate(sock, status);

    assert.equal(reads, 1);
    assert.equal(reactions, 2);
});

test('LID-format status authors are accepted as reaction recipients', async () => {
    setConfig({ enabled: false, reactOn: true, emojis: ['❤️'] });

    const status = makeStatus('LID-AUTHOR');
    status.key.participant = '123456789@lid';

    let sent;

    await handleStatusUpdate({
        relayMessage: async (...args) => { sent = args; }
    }, status);

    assert.deepEqual(sent[2].statusJidList, ['123456789@lid']);
    assert.equal(sent[1].reactionMessage.key.participant, '123456789@lid');
});

test('participantAlt is preferred as the status reaction recipient', async () => {
    setConfig({ enabled: false, reactOn: true, emojis: ['👍'] });

    const status = makeStatus('LID-WITH-PN-ALT');
    status.key.participant = '123456789@lid';
    status.key.participantAlt = '254700000001@s.whatsapp.net';

    let sent;

    await handleStatusUpdate({
        relayMessage: async (...args) => { sent = args; }
    }, status);

    assert.deepEqual(sent[2].statusJidList, ['254700000001@s.whatsapp.net']);
    assert.equal(sent[1].reactionMessage.key.participant, '123456789@lid');
});

test.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (process.env.HARLEY_AUTOSTATUS_CONFIG_PATH === configPath) {
        delete process.env.HARLEY_AUTOSTATUS_CONFIG_PATH;
    }
});