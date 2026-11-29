'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    validatePayload,
    compactValidatedFiles,
    exportLocalSnapshot
} = require('../session-import');

function credentials() {
    return {
        registered: true,
        noiseKey: { public: 'noise-public', private: 'noise-private' },
        signedIdentityKey: {
            public: 'identity-public',
            private: 'identity-private'
        },
        me: { id: '254700000000:1@s.whatsapp.net' }
    };
}

test('converts more than 1000 legacy files into exactly two compact files', () => {
    const files = {
        'creds.json': Buffer.from(JSON.stringify(credentials())).toString('base64')
    };

    for (let i = 0; i < 1205; i++) {
        files[`session-${i}.json`] = Buffer.from(
            JSON.stringify({ id: i, key: `value-${i}` })
        ).toString('base64');
    }

    const validated = validatePayload({
        version: 1,
        format: 'baileys-multi-file',
        files
    });

    assert.equal(validated.files.length, 1206);

    const compact = compactValidatedFiles(validated.files);

    assert.equal(compact.length, 2);
    assert.deepEqual(
        compact.map(([name]) => name).sort(),
        ['creds.json', 'signal-keys.json']
    );

    const keyMap = JSON.parse(
        compact.find(([name]) => name === 'signal-keys.json')[1].toString('utf8')
    );

    assert.equal(Object.keys(keyMap).length, 1205);
    assert.deepEqual(keyMap['session-1204.json'], {
        id: 1204,
        key: 'value-1204'
    });
});

test('exports compact local storage and preserves legacy key files', () => {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'harley-compact-export-')
    );

    try {
        fs.writeFileSync(
            path.join(directory, 'creds.json'),
            JSON.stringify(credentials())
        );

        fs.writeFileSync(
            path.join(directory, 'signal-keys.json'),
            JSON.stringify({
                'session-existing.json': { key: 'compact-value' }
            })
        );

        fs.writeFileSync(
            path.join(directory, 'pre-key-legacy.json'),
            JSON.stringify({ key: 'legacy-value' })
        );

        const encoded = exportLocalSnapshot(directory);
        const payload = JSON.parse(
            Buffer.from(encoded, 'base64').toString('utf8')
        );

        assert.deepEqual(
            Object.keys(payload.files).sort(),
            ['creds.json', 'signal-keys.json']
        );

        const keyMap = JSON.parse(
            Buffer.from(payload.files['signal-keys.json'], 'base64').toString('utf8')
        );

        assert.deepEqual(keyMap['session-existing.json'], {
            key: 'compact-value'
        });
        assert.deepEqual(keyMap['pre-key-legacy.json'], {
            key: 'legacy-value'
        });
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});