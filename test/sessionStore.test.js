'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    proto,
    BufferJSON
} = require('@whiskeysockets/baileys');

const {
    useCompactAuthState,
    STORE_FILE
} = require('../session-store');

function temporaryDirectory(t) {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'harley-compact-store-')
    );

    t.after(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    return directory;
}

test('persists and restores binary Signal keys', async t => {
    const directory = temporaryDirectory(t);
    const store = await useCompactAuthState(directory);

    const original = {
        public: Buffer.from([1, 2, 3]),
        private: Buffer.from([4, 5, 6])
    };

    await store.state.keys.set({
        'pre-key': { '123': original }
    });

    const restored = await store.state.keys.get('pre-key', ['123']);

    assert.deepEqual(restored['123'], original);
    assert.ok(fs.existsSync(path.join(directory, STORE_FILE)));
});

test('deletes keys when Baileys supplies null', async t => {
    const directory = temporaryDirectory(t);
    const store = await useCompactAuthState(directory);

    await store.state.keys.set({
        session: { 'device:1': Buffer.from([9, 8, 7]) }
    });

    await store.state.keys.set({
        session: { 'device:1': null }
    });

    const restored = await store.state.keys.get('session', ['device:1']);

    assert.equal(restored['device:1'], null);
});

test('recovers compact keys after recreating the store', async t => {
    const directory = temporaryDirectory(t);
    const first = await useCompactAuthState(directory);

    await first.state.keys.set({
        'sender-key': {
            'group@g.us': Buffer.from([11, 22, 33])
        }
    });

    const second = await useCompactAuthState(directory);
    const restored = await second.state.keys.get(
        'sender-key',
        ['group@g.us']
    );

    assert.deepEqual(
        restored['group@g.us'],
        Buffer.from([11, 22, 33])
    );
});

test('migrates legacy Baileys key files into one compact file', async t => {
    const directory = temporaryDirectory(t);
    const filename = 'pre-key-123.json';
    const value = { public: Buffer.from([1, 2]), private: Buffer.from([3, 4]) };

    fs.writeFileSync(
        path.join(directory, filename),
        JSON.stringify(value, BufferJSON.replacer)
    );

    const store = await useCompactAuthState(directory);

    assert.equal(fs.existsSync(path.join(directory, filename)), false);
    assert.equal(fs.existsSync(path.join(directory, STORE_FILE)), true);

    const restored = await store.state.keys.get('pre-key', ['123']);

    assert.deepEqual(restored['123'], value);
});

test('reconstructs app-state sync key protobuf values', async t => {
    const directory = temporaryDirectory(t);
    const store = await useCompactAuthState(directory);

    const value = {
        keyData: Buffer.from([1, 2, 3]),
        fingerprint: {
            rawId: 1,
            currentIndex: 1,
            deviceIndexes: []
        }
    };

    await store.state.keys.set({
        'app-state-sync-key': { 'sync-key': value }
    });

    const restored = await store.state.keys.get(
        'app-state-sync-key',
        ['sync-key']
    );

    assert.ok(
        restored['sync-key'] instanceof proto.Message.AppStateSyncKeyData
    );

    assert.deepEqual(
        Buffer.from(restored['sync-key'].keyData),
        value.keyData
    );
});

test('clear removes compact keys without deleting credentials', async t => {
    const directory = temporaryDirectory(t);
    const credentialsPath = path.join(directory, 'creds.json');

    fs.writeFileSync(credentialsPath, JSON.stringify({
        registered: true,
        testMarker: 'preserve-me'
    }));

    const store = await useCompactAuthState(directory);

    await store.state.keys.set({
        session: { 'one': Buffer.from([1]) }
    });

    await store.state.keys.clear();

    const restored = await store.state.keys.get('session', ['one']);
    const savedCredentials = JSON.parse(
        fs.readFileSync(credentialsPath, 'utf8')
    );

    assert.equal(restored.one, null);
    assert.equal(savedCredentials.testMarker, 'preserve-me');
    assert.equal(fs.existsSync(credentialsPath), true);
});

test('serializes repeated credential saves and preserves binary values', async t => {
    const directory = temporaryDirectory(t);
    const store = await useCompactAuthState(directory);

    const saves = [];

    for (let i = 0; i < 50; i++) {
        store.state.creds.testSequence = i;
        store.state.creds.testBuffer = Buffer.from([i, 255 - i]);

        saves.push(store.saveCreds());
    }

    await Promise.all(saves);

    const saved = JSON.parse(
        fs.readFileSync(path.join(directory, 'creds.json'), 'utf8'),
        BufferJSON.reviver
    );

    assert.equal(saved.testSequence, 49);
    assert.deepEqual(saved.testBuffer, Buffer.from([49, 206]));
});