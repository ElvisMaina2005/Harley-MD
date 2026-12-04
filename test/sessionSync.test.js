const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');

const {
    writeMarker,
    snapshotFingerprint,
    exportLocalSnapshot
} = require('../session-import');

const { createSessionSync } = require('../session-sync');

const sessionId = 'HM-' + 'A'.repeat(12);

const referenceHash = createHash('sha256')
    .update(sessionId)
    .digest('hex');

function credentials(identity = '123:4@s.whatsapp.net') {
    return {
        registered: true,
        noiseKey: {
            public: 'dummy-noise-public',
            private: 'dummy-noise-private'
        },
        signedIdentityKey: {
            public: 'dummy-identity-public',
            private: 'dummy-identity-private'
        },
        me: { id: identity }
    };
}

function writeCredentials(directory, value) {
    fs.writeFileSync(
        path.join(directory, 'creds.json'),
        JSON.stringify(value),
        { mode: 0o600 }
    );
}

function makeSnapshot(value) {
    const payload = {
        version: 1,
        format: 'baileys-multi-file',
        files: {
            'creds.json': Buffer.from(
                JSON.stringify(value)
            ).toString('base64')
        }
    };

    return Buffer.from(
        JSON.stringify(payload)
    ).toString('base64');
}

async function fixture(t) {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'harley-sync-test-')
    );

    t.after(() => {
        fs.rmSync(directory, {
            recursive: true,
            force: true
        });
    });

    writeCredentials(directory, credentials());

    const initialSnapshot = exportLocalSnapshot(directory);
    const initialFingerprint = snapshotFingerprint(initialSnapshot);

    writeMarker(
        directory,
        referenceHash,
        '1',
        initialFingerprint
    );

    const state = {
        creds: credentials(),
        keys: {
            set: async () => {}
        }
    };

    const errors = [];

    const sync = createSessionSync({
        state,
        sessionId,
        directory,
        debounceMs: 60000,
        saveCreds: async () => {
            writeCredentials(
                directory,
                credentials('567:8@s.whatsapp.net')
            );
        },
        onError: error => errors.push(error)
    });

    t.after(() => sync.stop());

    return {
        directory,
        sync,
        errors,
        initialFingerprint
    };
}

function readMarker(directory) {
    return JSON.parse(
        fs.readFileSync(
            path.join(directory, 'harley-session-fingerprint.json'),
            'utf8'
        )
    );
}

test('successful update advances the local revision', async t => {
    const f = await fixture(t);
    let uploadedSnapshot;

    const remoteClient = {
        async updateSession(reference, snapshot, expectedRevision) {
            assert.equal(reference, sessionId);
            assert.equal(expectedRevision, '1');

            uploadedSnapshot = snapshot;

            return {
                updated: true,
                revision: '2'
            };
        }
    };

    // Recreate with the simulated remote client.
    f.sync.stop();

    const sync = createSessionSync({
        state: {
            creds: credentials(),
            keys: { set: async () => {} }
        },
        sessionId,
        directory: f.directory,
        debounceMs: 60000,
        saveCreds: async () => {
            writeCredentials(
                f.directory,
                credentials('567:8@s.whatsapp.net')
            );
        },
        remoteClient,
        onError: error => f.errors.push(error)
    });

    t.after(() => sync.stop());

    await sync.saveCreds();
    await sync.flush();

    assert.ok(uploadedSnapshot);
    assert.equal(readMarker(f.directory).revision, '2');
    assert.equal(
        readMarker(f.directory).snapshotSha256,
        snapshotFingerprint(uploadedSnapshot)
    );
    assert.equal(f.errors.length, 0);
});

test('uncertain update recovers when remote already has the same snapshot', async t => {
    const f = await fixture(t);
    let uploadedSnapshot;

    const remoteClient = {
        async updateSession(reference, snapshot, expectedRevision) {
            uploadedSnapshot = snapshot;

            return {
                updated: false,
                currentRevision: '2'
            };
        },

        async retrieveSession(reference) {
            return {
                session: uploadedSnapshot,
                revision: '2'
            };
        }
    };

    const sync = createSessionSync({
        state: {
            creds: credentials(),
            keys: { set: async () => {} }
        },
        sessionId,
        directory: f.directory,
        debounceMs: 60000,
        saveCreds: async () => {
            writeCredentials(
                f.directory,
                credentials('567:8@s.whatsapp.net')
            );
        },
        remoteClient,
        onError: error => f.errors.push(error)
    });

    t.after(() => sync.stop());

    await sync.saveCreds();
    await sync.flush();

    assert.equal(readMarker(f.directory).revision, '2');
    assert.equal(
        readMarker(f.directory).snapshotSha256,
        snapshotFingerprint(uploadedSnapshot)
    );
    assert.equal(sync.getStatus().stopped, false);
    assert.equal(f.errors.length, 0);
});

test('genuine revision conflict stops without changing the marker', async t => {
    const f = await fixture(t);

    const differentRemoteSnapshot = makeSnapshot(
        credentials('999:9@s.whatsapp.net')
    );

    const remoteClient = {
        async updateSession() {
            return {
                updated: false,
                currentRevision: '2'
            };
        },

        async retrieveSession() {
            return {
                session: differentRemoteSnapshot,
                revision: '2'
            };
        }
    };

    const sync = createSessionSync({
        state: {
            creds: credentials(),
            keys: { set: async () => {} }
        },
        sessionId,
        directory: f.directory,
        debounceMs: 60000,
        saveCreds: async () => {
            writeCredentials(
                f.directory,
                credentials('567:8@s.whatsapp.net')
            );
        },
        remoteClient,
        onError: error => f.errors.push(error)
    });

    t.after(() => sync.stop());

    await sync.saveCreds();

    await assert.rejects(
        sync.flush(),
        /revision conflict/i
    );

    assert.equal(readMarker(f.directory).revision, '1');
    assert.equal(sync.getStatus().stopped, true);
    assert.equal(f.errors.length, 1);
});

test('HM1 reference initializes synchronization and advances the revision', async t => {
    const hm1SessionId =
        'HM1_' + 'A'.repeat(32) + '_' + 'B'.repeat(64);

    const hm1Hash = createHash('sha256')
        .update(hm1SessionId)
        .digest('hex');

    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'harley-hm1-sync-test-')
    );

    t.after(() => {
        fs.rmSync(directory, {
            recursive: true,
            force: true
        });
    });

    writeCredentials(directory, credentials());

    const initialSnapshot = exportLocalSnapshot(directory);
    const initialFingerprint = snapshotFingerprint(initialSnapshot);

    writeMarker(
        directory,
        hm1Hash,
        '1',
        initialFingerprint
    );

    const state = {
        creds: credentials(),
        keys: {
            set: async () => {}
        }
    };

    let uploadedSnapshot;

    const remoteClient = {
        async updateSession(reference, snapshot, expectedRevision) {
            assert.equal(reference, hm1SessionId);
            assert.equal(expectedRevision, '1');

            uploadedSnapshot = snapshot;

            return {
                updated: true,
                revision: '2'
            };
        }
    };

    const sync = createSessionSync({
        state,
        sessionId: hm1SessionId,
        directory,
        debounceMs: 60000,
        saveCreds: async () => {
            writeCredentials(
                directory,
                credentials('567:8@s.whatsapp.net')
            );
        },
        remoteClient
    });

    assert.ok(sync, 'HM1 reference should initialize synchronization');

    t.after(() => sync.stop());

    await sync.saveCreds();
    await sync.flush();

    assert.ok(uploadedSnapshot, 'HM1 session should be uploaded');
    assert.equal(readMarker(directory).revision, '2');
    assert.equal(
        readMarker(directory).snapshotSha256,
        snapshotFingerprint(uploadedSnapshot)
    );
});
