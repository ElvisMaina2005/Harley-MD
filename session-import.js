const fs = require('fs'); 
const path = require('path');
const { createHash, randomBytes } = require('crypto');

const MARKER = 'harley-session-fingerprint.json';
const LEGACY_PREFIX = 'HARLEY-MD:~';
const PERMANENT_PREFIX = 'HARLEY-MD:HM-';

const fingerprint = value =>
    createHash('sha256').update(value).digest('hex');

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

function sameIdentity(a, b) {
    return a?.registered === true && b?.registered === true &&
        a.noiseKey?.public && a.signedIdentityKey?.public &&
        JSON.stringify(a.noiseKey.public) === JSON.stringify(b.noiseKey?.public) &&
        JSON.stringify(a.signedIdentityKey.public) === JSON.stringify(b.signedIdentityKey?.public);
}

function writeMarker(dir, hash, revision, snapshotHash) {
    const tmp = path.join(
        dir,
        MARKER + '.tmp-' + randomBytes(6).toString('hex')
    );

    const marker = { sha256: hash };

    if (revision) marker.revision = revision;
    if (snapshotHash) marker.snapshotSha256 = snapshotHash;

    try {
        fs.writeFileSync(
            tmp,
            JSON.stringify(marker),
            { mode: 0o600, flag: 'wx' }
        );

        fs.renameSync(tmp, path.join(dir, MARKER));
    } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
}

const { validTimezone } = require('./lib/timezone');

function decodePayload(encoded) {
    if (typeof encoded !== 'string' || !encoded) {
        throw new Error('Invalid session payload.');
    }

    const decoded = Buffer.from(encoded, 'base64').toString('utf8');

    try {
        return JSON.parse(decoded);
    } catch {
        throw new Error('Invalid session payload.');
    }
}

function validatePayload(payload) {
    if (
        !payload ||
        payload.version !== 1 ||
        payload.format !== 'baileys-multi-file' ||
        !payload.files ||
        typeof payload.files !== 'object' ||
        Array.isArray(payload.files) ||
        !payload.files['creds.json']
    ) {
        throw new Error('Invalid session format.');
    }

    const files = Object.entries(payload.files).map(([name, content]) => {
        if (
            !/^[a-zA-Z0-9_.@+-]+\.json$/.test(name) ||
            name.includes('..') ||
            name === 'harley-timezone.json' ||
            name === MARKER ||
            typeof content !== 'string'
        ) {
            throw new Error('Invalid session file.');
        }

        const data = Buffer.from(content, 'base64');

        let parsed;

        try {
            parsed = JSON.parse(data.toString('utf8'));
        } catch {
            throw new Error(`Invalid session JSON file: ${name}`);
        }

        if (
            name === 'creds.json' &&
            parsed?.registered !== true
        ) {
            throw new Error(
                'Session credentials are not registered. Generate a fresh SESSION_ID.'
            );
        }

        return [name, data];
    });

    const credentials = JSON.parse(
        files.find(([name]) => name === 'creds.json')[1].toString('utf8')
    );

    if (
        !credentials.noiseKey?.public ||
        !credentials.noiseKey?.private ||
        !credentials.signedIdentityKey?.public ||
        !credentials.signedIdentityKey?.private ||
        !credentials.me?.id
    ) {
        throw new Error(
            'Session credentials are incomplete. Generate a fresh SESSION_ID.'
        );
    }

    return { files, credentials };
}

// Produce a consistent fingerprint regardless of file enumeration order.
function snapshotFingerprint(encoded) {
    const payload = decodePayload(encoded);

    if (
        !payload ||
        payload.version !== 1 ||
        payload.format !== 'baileys-multi-file' ||
        !payload.files ||
        typeof payload.files !== 'object' ||
        Array.isArray(payload.files)
    ) {
        throw new Error('Invalid session snapshot for fingerprinting.');
    }

    const sortedFiles = {};

    for (const name of Object.keys(payload.files).sort()) {
        sortedFiles[name] = payload.files[name];
    }

    const canonical = {
        version: 1,
        format: 'baileys-multi-file',
        files: sortedFiles
    };

    const timezone = validTimezone(payload.metadata?.timezone);

    if (timezone) {
        canonical.metadata = { timezone };
    }

    return fingerprint(JSON.stringify(canonical));
}

async function synchronizeLocalSnapshot(
    remote,
    sessionId,
    sessionDir,
    hash,
    expectedRevision,
    localSnapshot,
    localHash
) {
    const update = await remote.updateSession(
        sessionId,
        localSnapshot,
        expectedRevision
    );

    let revision = update.revision;

    if (!update.updated) {
        const current = await remote.retrieveSession(sessionId);

        if (snapshotFingerprint(current.session) !== localHash) {
            throw new Error(
                'Permanent session revision conflict. Local changes were not uploaded; session startup stopped to protect authentication data.'
            );
        }

        revision = current.revision;

        console.log(
            'Previously accepted local Harley-MD session update confirmed remotely.'
        );
    }

    writeMarker(sessionDir, hash, revision, localHash);

    return { revision, recovered: !update.updated };
}
// Export the existing local Baileys files in the pairing-site format.
const KEY_FILE = 'signal-keys.json';

function compactValidatedFiles(files) {
    const creds = files.find(([name]) => name === 'creds.json');

    if (!creds) throw new Error('Session credentials are missing.');

    const keys = Object.create(null);
    const compact = files.find(([name]) => name === KEY_FILE);

    if (compact) {
        const parsed = JSON.parse(compact[1].toString('utf8'));

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Compact authentication key store is invalid.');
        }

        Object.assign(keys, parsed);
    }

    for (const [name, data] of files) {
        if (name === 'creds.json' || name === KEY_FILE) continue;

        const value = JSON.parse(data.toString('utf8'));

        if (!Object.prototype.hasOwnProperty.call(keys, name)) {
            keys[name] = value;
        }
    }

    return [
        ['creds.json', creds[1]],
        [KEY_FILE, Buffer.from(JSON.stringify(keys), 'utf8')]
    ];
}

function exportLocalSnapshot(directory) {
    const credentialsPath = path.join(directory, 'creds.json');

    let credentials;
    let credentialsData;

    try {
        credentialsData = fs.readFileSync(credentialsPath);
        credentials = JSON.parse(credentialsData.toString('utf8'));
    } catch {
        throw new Error('Local session credentials are missing or invalid.');
    }

    if (credentials.registered !== true) {
        throw new Error('Local session credentials are not registered.');
    }

    const keys = Object.create(null);
    const compactPath = path.join(directory, KEY_FILE);

    if (fs.existsSync(compactPath)) {
        const compact = JSON.parse(fs.readFileSync(compactPath, 'utf8'));

        if (!compact || typeof compact !== 'object' || Array.isArray(compact)) {
            throw new Error('Local compact authentication key store is invalid.');
        }

        Object.assign(keys, compact);
    }

    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (
            !entry.isFile() ||
            entry.name === 'creds.json' ||
            entry.name === KEY_FILE ||
            entry.name === MARKER ||
            entry.name === 'harley-timezone.json' ||
            !/^[a-zA-Z0-9_.@+-]+\.json$/.test(entry.name) ||
            entry.name.includes('..')
        ) continue;

        const value = JSON.parse(
            fs.readFileSync(path.join(directory, entry.name), 'utf8')
        );

        if (!Object.prototype.hasOwnProperty.call(keys, entry.name)) {
            keys[entry.name] = value;
        }
    }

    const payload = {
        version: 1,
        format: 'baileys-multi-file',
        files: {
            'creds.json': credentialsData.toString('base64'),
            [KEY_FILE]: Buffer.from(JSON.stringify(keys), 'utf8').toString('base64')
        }
    };

    const timezoneFile = readJson(
        path.join(directory, 'harley-timezone.json')
    );

    const timezone = validTimezone(timezoneFile?.timezone);

    if (timezone) payload.metadata = { timezone };

    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}
async function importSession() {
    const sessionDir = path.resolve(__dirname, 'session');

    const sessionId = process.env.SESSION_ID?.trim();
    const existing = readJson(path.join(sessionDir, 'creds.json'));

    if (!sessionId) {
        console.log(
            existing ? 'Existing session found.' : 'No SESSION_ID configured.'
        );
        return;
    }

    const hash = fingerprint(sessionId);
    const marker = readJson(path.join(sessionDir, MARKER));

    const permanent = sessionId.startsWith(PERMANENT_PREFIX);

    if (!permanent && !sessionId.startsWith(LEGACY_PREFIX)) {
        throw new Error('Invalid Harley-MD session prefix.');
    }

    let payload;
    let remoteRevision = null;

    if (permanent) {
        const remote = require('./session-remote');

        // Always retrieve the remote revision before deciding which copy wins.
        const result = await remote.retrieveSession(sessionId);

        payload = decodePayload(result.session);
        remoteRevision = result.revision;

        // Detect local authentication changes made after the last successful sync.
        if (
            existing?.registered === true &&
            marker?.sha256 === hash &&
            typeof marker.revision === 'string' &&
            typeof marker.snapshotSha256 === 'string'
        ) {
            const localSnapshot = exportLocalSnapshot(sessionDir);
            const localHash = snapshotFingerprint(localSnapshot);

            if (localHash !== marker.snapshotSha256) {
                // Only upload if the remote revision has not changed.
                await synchronizeLocalSnapshot(
                    remote,
                    sessionId,
                    sessionDir,
                    hash,
                    marker.revision,
                    localSnapshot,
                    localHash
                );

                console.log(
                    'Local Harley-MD session changes synchronized.'
                );

                return;
            }

            if (BigInt(remoteRevision) < BigInt(marker.revision)) {
                throw new Error(
                    'Remote Harley-MD session revision is older than the last synchronized revision.'
                );
            }

            if (remoteRevision === marker.revision) {
                console.log(
                    'Existing permanent Harley-MD session is synchronized.'
                );
                return;
            }
        }
    } else {
        // Preserve the original legacy Base64 session format.
        const encoded = sessionId.slice(LEGACY_PREFIX.length);
        payload = decodePayload(encoded);

        if (
            existing?.registered === true &&
            marker?.sha256 === hash
        ) {
            console.log('Existing session found (same SESSION_ID).');
            return;
        }
    }

    const { files, credentials: incoming } = validatePayload(payload);

    // Retain the original legacy migration protection.
    if (!permanent && sameIdentity(existing, incoming)) {
        writeMarker(sessionDir, hash);
        console.log('Existing session found (fingerprint initialized).');
        return;
    }

    const staging = fs.mkdtempSync(
        path.join(__dirname, '.session-import-')
    );

    try {
        const compactFiles = compactValidatedFiles(files);

        for (const [name, data] of compactFiles) {
            fs.writeFileSync(
                path.join(staging, name),
                data,
                { mode: 0o600 }
            );
        }

        const timezone = validTimezone(payload.metadata?.timezone);

        if (timezone) {
            fs.writeFileSync(
                path.join(staging, 'harley-timezone.json'),
                JSON.stringify({ timezone }),
                { mode: 0o600 }
            );
        }

        let backup;
        let installed = false;

        try {
            if (fs.existsSync(sessionDir)) {
                backup = path.join(
                    __dirname,
                    'session-backup-' +
                    Date.now() +
                    '-' +
                    randomBytes(6).toString('hex')
                );

                fs.renameSync(sessionDir, backup);
            }

            fs.renameSync(staging, sessionDir);
            installed = true;

            if (permanent) {
                writeMarker(
                    sessionDir,
                    hash,
                    remoteRevision,
                    snapshotFingerprint(
                        Buffer.from(
                            JSON.stringify(payload),
                            'utf8'
                        ).toString('base64')
                    )
                );
            } else {
                writeMarker(sessionDir, hash);
            }
        } catch (error) {
            if (installed && fs.existsSync(sessionDir)) {
                fs.rmSync(sessionDir, {
                    recursive: true,
                    force: true
                });
            }

            if (backup && fs.existsSync(backup)) {
                fs.renameSync(backup, sessionDir);
            }

            throw error;
        }
        console.log(
            backup
                ? 'New Harley-MD session imported. Previous session backed up.'
                : 'Harley-MD session imported.'
        );
    } finally {
        if (fs.existsSync(staging)) {
            fs.rmSync(staging, {
                recursive: true,
                force: true
            });
        }
    }
}

module.exports = {
    importSession,
    writeMarker,
    snapshotFingerprint,
    exportLocalSnapshot,
    validatePayload,
    compactValidatedFiles,
    synchronizeLocalSnapshot
};
