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

test('flush waits for pending Signal key writes before uploading', async t => {
    const f = await fixture(t);

    let releaseWrite;
    let uploadCount = 0;

    const pendingWrite = new Promise(resolve => {
        releaseWrite = () => {
            fs.writeFileSync(
                path.join(f.directory, 'session-test.json'),
                JSON.stringify({ marker: 'written' })
            );
            resolve();
        };
    });

    const remoteClient = {
        async updateSession(reference, snapshot, expectedRevision) {
            uploadCount++;

            return {
                updated: true,
                revision: String(Number(expectedRevision) + 1)
            };
        }
    };

    const state = {
        creds: credentials(),
        keys: {
            set: async () => pendingWrite
        }
    };

    const sync = createSessionSync({
        state,
        sessionId,
        directory: f.directory,
        debounceMs: 60000,
        saveCreds: async () => {},
        remoteClient,
        onError: error => f.errors.push(error)
    });

    t.after(() => sync.stop());

    const keyWrite = state.keys.set({
        'session-test': {
            'pending-key': { value: 'test' }
        }
    });

    const flush = sync.flush();

    await new Promise(resolve => setTimeout(resolve, 100));

    assert.equal(
        uploadCount,
        0,
        'Remote upload must wait for the pending local key write'
    );

    releaseWrite();

    await keyWrite;
    await flush;

    assert.equal(uploadCount, 1);
    assert.equal(sync.getStatus().pendingWrites, 0);
    assert.equal(sync.getStatus().revision, '2');
});

test('flush synchronizes writes that arrive during an active remote upload', async t => {
    const f = await fixture(t);

    let signalFirstUploadStarted;
    let releaseFirstUpload;

    const firstUploadStarted = new Promise(resolve => {
        signalFirstUploadStarted = resolve;
    });

    const firstUploadGate = new Promise(resolve => {
        releaseFirstUpload = resolve;
    });

    const uploadedSnapshots = [];

    const remoteClient = {
        async updateSession(reference, snapshot, expectedRevision) {
            uploadedSnapshots.push(
                JSON.parse(Buffer.from(snapshot, 'base64').toString('utf8'))
            );

            if (uploadedSnapshots.length === 1) {
                signalFirstUploadStarted();
                await firstUploadGate;
            }

            return {
                updated: true,
                revision: String(Number(expectedRevision) + 1)
            };
        }
    };

    const state = {
        creds: credentials(),
        keys: {
            set: async data => {
                fs.writeFileSync(
                    path.join(f.directory, 'session-key-update.json'),
                    JSON.stringify(data)
                );
            }
        }
    };

    const sync = createSessionSync({
        state,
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

    const flush = sync.flush();

    try {
        await Promise.race([
            firstUploadStarted,
            new Promise((_, reject) =>
                setTimeout(
                    () => reject(new Error('First upload did not start')),
                    2000
                )
            )
        ]);

        const keyWrite = state.keys.set({
            'session-test': {
                'second-key': { value: 'written-during-upload' }
            }
        });

        await keyWrite;

        releaseFirstUpload();

        await flush;
    } finally {
        releaseFirstUpload();
    }

    assert.equal(uploadedSnapshots.length, 2);
    assert.equal(
        Object.hasOwn(uploadedSnapshots[0].files, 'session-key-update.json'),
        false,
        'First snapshot should not contain the later key write'
    );
    assert.equal(
        Object.hasOwn(uploadedSnapshots[1].files, 'session-key-update.json'),
        true,
        'Second snapshot should contain the later key write'
    );
    assert.equal(sync.getStatus().pendingWrites, 0);
    assert.equal(sync.getStatus().revision, '3');
});

test('automatic sync debounces writes arriving during an active upload', async t => {
    const f = await fixture(t);

    let signalFirstUploadStarted;
    let releaseFirstUpload;
    let signalSecondUploadStarted;

    const firstUploadStarted = new Promise(resolve => {
        signalFirstUploadStarted = resolve;
    });

    const firstUploadGate = new Promise(resolve => {
        releaseFirstUpload = resolve;
    });

    const secondUploadStarted = new Promise(resolve => {
        signalSecondUploadStarted = resolve;
    });

    let uploadCount = 0;

    const remoteClient = {
        async updateSession(reference, snapshot, expectedRevision) {
            uploadCount++;

            if (uploadCount === 1) {
                signalFirstUploadStarted();
                await firstUploadGate;
            }

            if (uploadCount === 2) {
                signalSecondUploadStarted();
            }

            return {
                updated: true,
                revision: String(Number(expectedRevision) + 1)
            };
        }
    };

    const state = {
        creds: credentials(),
        keys: {
            set: async data => {
                fs.writeFileSync(
                    path.join(f.directory, 'session-key-update.json'),
                    JSON.stringify(data)
                );
            }
        }
    };

    const sync = createSessionSync({
        state,
        sessionId,
        directory: f.directory,
        debounceMs: 250,
        minIntervalMs: 0,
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

    try {
        await sync.saveCreds();
        await Promise.race([
            firstUploadStarted,
            new Promise((_, reject) =>
                setTimeout(
                    () => reject(new Error('First upload did not start')),
                    2000
                )
            )
        ]);

        await state.keys.set({
            'session-test': {
                'second-key': { value: 'written-during-upload' }
            }
        });

        releaseFirstUpload();

        await new Promise(resolve => setTimeout(resolve, 40));

        assert.equal(
            uploadCount,
            1,
            'A second automatic upload must respect the debounce period'
        );

        await Promise.race([
            secondUploadStarted,
            new Promise((_, reject) =>
                setTimeout(
                    () => reject(new Error('Second upload did not start')),
                    2000
                )
            )
        ]);

        assert.equal(uploadCount, 2);
        assert.equal(sync.getStatus().revision, '3');
        assert.equal(f.errors.length, 0);
    } finally {
        releaseFirstUpload();
    }
});


test('automatic sync enforces the minimum upload interval', async t => {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'harley-sync-interval-test-')
    );

    t.after(() => {
        fs.rmSync(directory, {
            recursive: true,
            force: true
        });
    });

    writeCredentials(directory, credentials());

    const initialSnapshot = exportLocalSnapshot(directory);

    writeMarker(
        directory,
        referenceHash,
        '1',
        snapshotFingerprint(initialSnapshot)
    );

    let uploadCount = 0;
    let signalSecondUpload;

    const secondUploadStarted = new Promise(resolve => {
        signalSecondUpload = resolve;
    });

    const remoteClient = {
        async updateSession(reference, snapshot, expectedRevision) {
            uploadCount++;

            if (uploadCount === 2) {
                signalSecondUpload();
            }

            return {
                updated: true,
                revision: String(Number(expectedRevision) + 1)
            };
        }
    };

    const state = {
        creds: credentials(),
        keys: {
            set: async data => {
                fs.writeFileSync(
                    path.join(directory, 'session-key-update.json'),
                    JSON.stringify(data)
                );
            }
        }
    };

    const sync = createSessionSync({
        state,
        sessionId,
        directory,
        debounceMs: 10,
        minIntervalMs: 300,
        saveCreds: async () => {
            writeCredentials(
                directory,
                credentials('567:8@s.whatsapp.net')
            );
        },
        remoteClient,
        onError: error => {
            throw error;
        }
    });

    t.after(() => sync.stop());

    await sync.saveCreds();

    const firstUploadDeadline = Date.now() + 2000;

    while (uploadCount < 1 && Date.now() < firstUploadDeadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }

    assert.equal(uploadCount, 1, 'The first upload should happen promptly');

    await state.keys.set({
        'session-test': {
            'interval-test-key': { value: 'second-snapshot' }
        }
    });

    await new Promise(resolve => setTimeout(resolve, 80));

    assert.equal(
        uploadCount,
        1,
        'A second automatic upload must wait for the minimum interval'
    );

    await Promise.race([
        secondUploadStarted,
        new Promise((_, reject) =>
            setTimeout(
                () => reject(new Error('Second upload did not start')),
                2000
            )
        )
    ]);

    assert.equal(uploadCount, 2);
    assert.equal(sync.getStatus().revision, '3');
});
