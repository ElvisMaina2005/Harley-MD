'use strict';

const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');

const {
    BufferJSON,
    proto,
    initAuthCreds
} = require('@whiskeysockets/baileys');

const STORE_FILE = 'signal-keys.json';

const KEY_TYPES = [
    'pre-key',
    'session',
    'sender-key',
    'sender-key-memory',
    'app-state-sync-key',
    'app-state-sync-version',
    'lid-mapping',
    'device-list',
    'tctoken',
    'identity-key'
];

const RESERVED_FILES = new Set([
    'creds.json',
    STORE_FILE,
    'harley-timezone.json',
    'harley-session-fingerprint.json'
]);

function fixFileName(file) {
    return file.replace(/\//g, '__').replace(/:/g, '-');
}

function keyFile(type, id) {
    if (
        !KEY_TYPES.includes(type) ||
        typeof id !== 'string' ||
        !id ||
        id.includes('\0')
    ) {
        throw new Error('Invalid Baileys authentication key identifier.');
    }

    return fixFileName(`${type}-${id}.json`);
}

function parseJsonFile(file) {
    return JSON.parse(
        fs.readFileSync(file, 'utf8'),
        BufferJSON.reviver
    );
}

function atomicWrite(file, contents) {
    const temporary = file + '.tmp-' + randomBytes(8).toString('hex');

    try {
        fs.writeFileSync(temporary, contents, {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx'
        });

        fs.renameSync(temporary, file);
    } finally {
        if (fs.existsSync(temporary)) {
            fs.unlinkSync(temporary);
        }
    }
}

async function useCompactAuthState(directory) {
    fs.mkdirSync(directory, { recursive: true });

    const credentialsPath = path.join(directory, 'creds.json');
    const keysPath = path.join(directory, STORE_FILE);

    let creds;

    try {
        creds = parseJsonFile(credentialsPath);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw new Error('Local Harley-MD credentials could not be read.');
        }

        creds = initAuthCreds();
    }

    if (!creds || typeof creds !== 'object' || Array.isArray(creds)) {
        throw new Error('Local Harley-MD credentials are invalid.');
    }

    let keys = Object.create(null);

    try {
        const stored = parseJsonFile(keysPath);

        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
            throw new Error('Compact authentication key store is invalid.');
        }

        keys = Object.assign(Object.create(null), stored);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }

    // Migrate old Baileys per-key files without deleting them until
    // the complete compact key store has been written successfully.
    const legacyFiles = [];

    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (
            !entry.isFile() ||
            !entry.name.endsWith('.json') ||
            RESERVED_FILES.has(entry.name) ||
            entry.name.includes('..')
        ) {
            continue;
        }

        const recognized = KEY_TYPES.some(type =>
            entry.name.startsWith(`${type}-`)
        );

        if (!recognized) continue;

        const fullPath = path.join(directory, entry.name);
        const value = parseJsonFile(fullPath);

        if (!Object.prototype.hasOwnProperty.call(keys, entry.name)) {
            keys[entry.name] = value;
        }

        legacyFiles.push(fullPath);
    }

    let writeQueue = Promise.resolve();

    function persistKeys() {
        const serialized = JSON.stringify(keys, BufferJSON.replacer);

        const operation = writeQueue
            .catch(() => {})
            .then(() => {
                atomicWrite(keysPath, serialized);
            });

        writeQueue = operation;
        return operation;
    }

    let credentialsWriteQueue = Promise.resolve();

    function persistCredentials() {
        const serialized = JSON.stringify(creds, BufferJSON.replacer);

        const operation = credentialsWriteQueue
            .catch(() => {})
            .then(() => {
                atomicWrite(credentialsPath, serialized);
            });

        credentialsWriteQueue = operation;
        return operation;
    }

    if (legacyFiles.length) {
        await persistKeys();

        // The compact copy is now safely installed. Remove only the
        // recognized legacy key files, never credentials or metadata.
        for (const file of legacyFiles) {
            fs.unlinkSync(file);
        }

        console.log(
            `[SESSION STORE] Migrated ${legacyFiles.length} legacy authentication key files.`
        );
    }

    const keyStore = {
        get: async (type, ids) => {
            await writeQueue.catch(() => {});

            const result = {};

            for (const id of ids) {
                const filename = keyFile(type, id);

                let value = Object.prototype.hasOwnProperty.call(keys, filename)
                    ? keys[filename]
                    : null;

                if (type === 'app-state-sync-key' && value) {
                    value = proto.Message.AppStateSyncKeyData.fromObject(value);
                }

                result[id] = value;
            }

            return result;
        },

        set: async data => {
            for (const category of Object.keys(data)) {
                if (!KEY_TYPES.includes(category)) {
                    throw new Error('Unknown Baileys authentication key category.');
                }

                for (const id of Object.keys(data[category] || {})) {
                    const filename = keyFile(category, id);
                    const value = data[category][id];

                    if (value === null || value === undefined) {
                        delete keys[filename];
                    } else {
                        keys[filename] = value;
                    }
                }
            }

            await persistKeys();
        },

        clear: async () => {
            keys = Object.create(null);
            await persistKeys();
        }
    };

    return {
        state: {
            creds,
            keys: keyStore
        },
        saveCreds: async () => persistCredentials()
    };
}

module.exports = {
    useCompactAuthState,
    STORE_FILE,
    KEY_TYPES
};
