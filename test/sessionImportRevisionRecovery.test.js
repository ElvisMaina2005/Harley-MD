'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const {
    writeMarker,
    snapshotFingerprint,
    synchronizeLocalSnapshot
} = require('../session-import');

const MARKER = 'harley-session-fingerprint.json';
const sessionId = 'HARLEY-MD:HM-' + 'A'.repeat(32);
const hash = createHash('sha256').update(sessionId).digest('hex');

function snapshot(identity) {
    const payload = {
        version: 1,
        format: 'baileys-multi-file',
        files: {
            'creds.json': Buffer.from(JSON.stringify({
                registered: true,
                noiseKey: { public: 'noise', private: 'noise-private' },
                signedIdentityKey: {
                    public: 'identity',
                    private: 'identity-private'
                },
                me: { id: identity }
            })).toString('base64')
        }
    };

    return Buffer.from(JSON.stringify(payload)).toString('base64');
}

function fixture() {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'harley-import-recovery-')
    );

    const localSnapshot = snapshot('local@s.whatsapp.net');
    const localHash = snapshotFingerprint(localSnapshot);

    writeMarker(directory, hash, '5', 'old-fingerprint');

    return {
        directory,
        localSnapshot,
        localHash,
        markerPath: path.join(directory, MARKER)
    };
}

test('accepted update writes the returned revision without retrieving', async () => {
    const f = fixture();
    let retrieved = false;

    try {
        const remote = {
            updateSession: async (id, data, revision) => {
                assert.equal(id, sessionId);
                assert.equal(data, f.localSnapshot);
                assert.equal(revision, '5');
                return { updated: true, revision: '6' };
            },
            retrieveSession: async () => {
                retrieved = true;
                throw new Error('Unexpected retrieval');
            }
        };

        await synchronizeLocalSnapshot(
            remote, sessionId, f.directory, hash, '5',
            f.localSnapshot, f.localHash
        );

        const marker = JSON.parse(fs.readFileSync(f.markerPath, 'utf8'));
        assert.equal(marker.revision, '6');
        assert.equal(marker.snapshotSha256, f.localHash);
        assert.equal(retrieved, false);
    } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
    }
});

test('rejected update recovers when remote snapshot already matches', async () => {
    const f = fixture();

    try {
        const remote = {
            updateSession: async () => ({ updated: false }),
            retrieveSession: async () => ({
                session: f.localSnapshot,
                revision: '7'
            })
        };

        const result = await synchronizeLocalSnapshot(
            remote, sessionId, f.directory, hash, '5',
            f.localSnapshot, f.localHash
        );

        const marker = JSON.parse(fs.readFileSync(f.markerPath, 'utf8'));
        assert.equal(result.recovered, true);
        assert.equal(marker.revision, '7');
        assert.equal(marker.snapshotSha256, f.localHash);
    } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
    }
});

test('genuine revision conflict preserves the existing marker', async () => {
    const f = fixture();

    try {
        const before = fs.readFileSync(f.markerPath, 'utf8');

        const remote = {
            updateSession: async () => ({ updated: false }),
            retrieveSession: async () => ({
                session: snapshot('different@s.whatsapp.net'),
                revision: '8'
            })
        };

        await assert.rejects(
            synchronizeLocalSnapshot(
                remote, sessionId, f.directory, hash, '5',
                f.localSnapshot, f.localHash
            ),
            /Permanent session revision conflict/
        );

        assert.equal(fs.readFileSync(f.markerPath, 'utf8'), before);
    } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
    }
});

test('failed remote verification preserves the existing marker', async () => {
    const f = fixture();

    try {
        const before = fs.readFileSync(f.markerPath, 'utf8');

        const remote = {
            updateSession: async () => ({ updated: false }),
            retrieveSession: async () => {
                throw new Error('Remote retrieval unavailable');
            }
        };

        await assert.rejects(
            synchronizeLocalSnapshot(
                remote, sessionId, f.directory, hash, '5',
                f.localSnapshot, f.localHash
            ),
            /Remote retrieval unavailable/
        );

        assert.equal(fs.readFileSync(f.markerPath, 'utf8'), before);
    } finally {
        fs.rmSync(f.directory, { recursive: true, force: true });
    }
});