/**
 * Direct encrypted Firestore transport for permanent Harley-MD sessions.
 * Uses the Pair Site's chunked remote_sessions payload format.
 * Retains backward-compatible reads for legacy ciphertext documents.
 */
'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const axios = require('axios');

let adminSdk;

function firebaseAdmin() {
    if (!adminSdk) adminSdk = require('firebase-admin');
    return adminSdk;
}

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'harley-md-session-store';
const COLLECTION = 'remote_sessions';
const PAYLOAD_COLLECTION = 'payloads';
const CHUNK_COLLECTION = 'chunks';
const CHUNK_SIZE = 700 * 1024;
const MAX_CHUNKS = 10000;
const BATCH_SIZE = 400;
const PREFIX = 'HARLEY-MD:HM-';

let database;

function normalizeReference(reference) {
    if (typeof reference !== 'string') return null;

    const match = reference.trim().toUpperCase().match(
        /^(?:HARLEY-MD:)?(HM-[A-Z0-9_-]{12})$/
    );

    return match ? match[1] : null;
}

function encryptionKey() {
    const value = process.env.SESSION_STORE_ENCRYPTION_KEY || '';

    if (!/^[a-fA-F0-9]{64}$/.test(value)) {
        throw new Error(
            'SESSION_STORE_ENCRYPTION_KEY must be a 64-character hexadecimal key.'
        );
    }

    return Buffer.from(value, 'hex');
}

function firestore() {
    if (database) return database;

    const admin = firebaseAdmin();
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    let app;

    if (admin.apps.length) {
        app = admin.app();
    } else if (raw) {
        let credentials;

        try {
            credentials = JSON.parse(raw);
        } catch {
            throw new Error(
                'FIREBASE_SERVICE_ACCOUNT must contain valid service-account JSON.'
            );
        }

        if (credentials.private_key) {
            credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
        }

        app = admin.initializeApp({
            credential: admin.credential.cert(credentials),
            projectId: PROJECT_ID
        });
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
        app = admin.initializeApp({
            credential: admin.credential.applicationDefault(),
            projectId: PROJECT_ID
        });
    } else {
        throw new Error(
            'Firebase credentials are missing. Set FIREBASE_SERVICE_ACCOUNT or GOOGLE_APPLICATION_CREDENTIALS.'
        );
    }

    database = app.firestore();
    return database;
}

function encrypt(plaintext) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);

    const ciphertext = Buffer.concat([
        cipher.update(plaintext, 'utf8'),
        cipher.final()
    ]);

    return {
        encryption: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64')
    };
}

function decrypt(record) {
    if (
        !record ||
        record.encryption !== 'aes-256-gcm' ||
        typeof record.iv !== 'string' ||
        typeof record.tag !== 'string' ||
        typeof record.ciphertext !== 'string'
    ) {
        throw new Error(
            'Stored Harley-MD session has an invalid encryption record.'
        );
    }

    const decipher = createDecipheriv(
        'aes-256-gcm',
        encryptionKey(),
        Buffer.from(record.iv, 'base64')
    );

    decipher.setAuthTag(Buffer.from(record.tag, 'base64'));

    return Buffer.concat([
        decipher.update(Buffer.from(record.ciphertext, 'base64')),
        decipher.final()
    ]).toString('utf8');
}

function validRevision(value) {
    return typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
}

function fullSession(snapshot) {
    if (typeof snapshot !== 'string' || !snapshot) {
        throw new Error('Invalid Harley-MD session snapshot.');
    }

    let payload;

    try {
        const decoded = Buffer.from(snapshot, 'base64');
        payload = JSON.parse(decoded.toString('utf8'));

        if (decoded.toString('base64') !== snapshot) {
            throw new Error('Invalid Base64 encoding.');
        }
    } catch {
        throw new Error('Invalid Harley-MD session snapshot.');
    }

    if (
        payload?.version !== 1 ||
        payload?.format !== 'baileys-multi-file' ||
        !payload.files ||
        typeof payload.files !== 'object' ||
        Array.isArray(payload.files) ||
        typeof payload.files['creds.json'] !== 'string'
    ) {
        throw new Error('Invalid Harley-MD session snapshot format.');
    }

    let credentials;

    try {
        credentials = JSON.parse(
            Buffer.from(payload.files['creds.json'], 'base64').toString('utf8')
        );
    } catch {
        throw new Error('Invalid Harley-MD session credentials.');
    }

    if (credentials?.registered !== true) {
        throw new Error('Harley-MD session credentials are not registered.');
    }

    return snapshot;
}

function payloadReference(document, payloadId) {
    return document
        .collection(PAYLOAD_COLLECTION)
        .doc(payloadId);
}

function payloadChunks(encrypted) {
    const chunks = [];

    for (
        let offset = 0;
        offset < encrypted.ciphertext.length;
        offset += CHUNK_SIZE
    ) {
        chunks.push(
            encrypted.ciphertext.slice(offset, offset + CHUNK_SIZE)
        );
    }

    if (!chunks.length || chunks.length > MAX_CHUNKS) {
        throw new Error('Encrypted session has an unsupported chunk count.');
    }

    return chunks;
}

async function writePayload(document, payloadId, encrypted) {
    const chunks = payloadChunks(encrypted);

    const collection = payloadReference(document, payloadId)
        .collection(CHUNK_COLLECTION);

    for (
        let offset = 0;
        offset < chunks.length;
        offset += BATCH_SIZE
    ) {
        const batch = firestore().batch();
        const group = chunks.slice(offset, offset + BATCH_SIZE);

        group.forEach((data, index) => {
            const chunkIndex = offset + index;
            const chunkId = String(chunkIndex).padStart(6, '0');

            batch.create(collection.doc(chunkId), {
                index: chunkIndex,
                data
            });
        });

        await batch.commit();
    }

    return chunks.length;
}

async function deletePayload(document, payloadId) {
    if (!payloadId) return;

    try {
        const collection = payloadReference(document, payloadId)
            .collection(CHUNK_COLLECTION);

        const snapshot = await collection.get();

        for (
            let offset = 0;
            offset < snapshot.docs.length;
            offset += BATCH_SIZE
        ) {
            const batch = firestore().batch();

            snapshot.docs
                .slice(offset, offset + BATCH_SIZE)
                .forEach(doc => batch.delete(doc.ref));

            await batch.commit();
        }
    } catch (error) {
        console.error(
            '[SESSION STORE] Payload cleanup failed:',
            error.message
        );
    }
}

async function decryptChunked(document, data) {
    if (
        data.encryption !== 'aes-256-gcm' ||
        typeof data.iv !== 'string' ||
        typeof data.tag !== 'string' ||
        typeof data.payloadId !== 'string' ||
        !/^[a-f0-9]{32}$/.test(data.payloadId) ||
        !Number.isInteger(data.chunkCount) ||
        data.chunkCount < 1 ||
        data.chunkCount > MAX_CHUNKS
    ) {
        throw new Error('Stored Harley-MD session payload metadata is invalid.');
    }

    const collection = payloadReference(document, data.payloadId)
        .collection(CHUNK_COLLECTION);

    const snapshot = await collection
        .orderBy('index', 'asc')
        .get();

    if (snapshot.size !== data.chunkCount) {
        throw new Error('Stored Harley-MD session has missing or extra chunks.');
    }

    const parts = [];

    snapshot.docs.forEach((doc, expectedIndex) => {
        const chunk = doc.data();
        const expectedId = String(expectedIndex).padStart(6, '0');

        if (
            doc.id !== expectedId ||
            chunk.index !== expectedIndex ||
            typeof chunk.data !== 'string' ||
            !chunk.data.length ||
            chunk.data.length > CHUNK_SIZE ||
            (
                expectedIndex < data.chunkCount - 1 &&
                chunk.data.length !== CHUNK_SIZE
            )
        ) {
            throw new Error('Stored Harley-MD session contains an invalid chunk.');
        }

        parts.push(chunk.data);
    });

    const ciphertext = parts.join('');

    return decrypt({
        encryption: data.encryption,
        iv: data.iv,
        tag: data.tag,
        ciphertext
    });
}

function isModernReference(reference) {
    return typeof reference === 'string' &&
        /^HM1_[a-fA-F0-9]{32}_[a-fA-F0-9]{64}$/.test(reference.trim());
}

function privateConfigApiUrl(route) {
    const configured = process.env.PRIVATE_CONFIG_API_URL?.trim();

    if (!configured) {
        throw new Error(
            'PRIVATE_CONFIG_API_URL is required for modern Harley-MD sessions.'
        );
    }

    let base;

    try {
        base = new URL(configured);
    } catch {
        throw new Error('PRIVATE_CONFIG_API_URL is invalid.');
    }

    if (
        base.protocol !== 'https:' &&
        !['localhost', '127.0.0.1'].includes(base.hostname)
    ) {
        throw new Error('Private Config API must use HTTPS.');
    }

    if (base.username || base.password) {
        throw new Error('Private Config API URL must not contain credentials.');
    }

    return new URL(route, base.toString().replace(/\/+$/, '') + '/').toString();
}

async function retrieveModernSession(reference) {
    try {
        const response = await axios.post(
            privateConfigApiUrl('/api/sessions/retrieve'),
            {},
            {
                headers: {
                    Authorization: `Bearer ${reference.trim()}`,
                    'Content-Type': 'application/json'
                },
                timeout: 120000,
                maxContentLength: 64 * 1024 * 1024,
                maxBodyLength: 1024 * 1024,
                maxRedirects: 0
            }
        );

        if (
            response.data?.ok !== true ||
            typeof response.data.session !== 'string' ||
            !validRevision(String(response.data.revision))
        ) {
            throw new Error('Private Config API returned an invalid session response.');
        }

        fullSession(response.data.session);

        return {
            session: response.data.session,
            revision: String(response.data.revision)
        };
    } catch (error) {
        if (error.message === 'Private Config API returned an invalid session response.') {
            throw error;
        }

        throw new Error(
            `Private Config API session retrieval failed: ${
                error.response?.status
                    ? `HTTP ${error.response.status}`
                    : error.code || 'connection error'
            }`
        );
    }
}

async function updateModernSession(reference, snapshot, expectedRevision) {
    fullSession(snapshot);

    try {
        const response = await axios.put(
            privateConfigApiUrl('/api/sessions/update'),
            {
                snapshot,
                expectedRevision: String(expectedRevision)
            },
            {
                headers: {
                    Authorization: `Bearer ${reference.trim()}`,
                    'Content-Type': 'application/json'
                },
                timeout: 360000,
                maxContentLength: 64 * 1024 * 1024,
                maxBodyLength: 64 * 1024 * 1024,
                maxRedirects: 0
            }
        );

        if (
            response.data?.ok !== true ||
            response.data?.updated !== true ||
            !validRevision(String(response.data.revision))
        ) {
            throw new Error('Private Config API returned an invalid update response.');
        }

        return {
            updated: true,
            revision: String(response.data.revision)
        };
    } catch (error) {
        if (error.response?.status === 409) {
            return { updated: false };
        }

        throw new Error(
            `Private Config API session update failed: ${
                error.response?.status
                    ? `HTTP ${error.response.status}`
                    : error.code || 'connection error'
            }`
        );
    }
}
async function retrieveSession(reference) {
    if (isModernReference(reference)) {
        return retrieveModernSession(reference);
    }

    const id = normalizeReference(reference);

    if (!id) {
        throw new Error('Invalid permanent Harley-MD session reference.');
    }

    const db = firestore();
    const document = db.collection(COLLECTION).doc(id);
    const snap = await document.get();

    if (!snap.exists || snap.data()?.status !== 'active') {
        throw new Error(
            'Harley-MD session reference was not found or has been revoked.'
        );
    }

    const data = snap.data();

    // Backward compatibility for sessions created before chunk storage.
    const session = typeof data.ciphertext === 'string'
        ? decrypt(data)
        : await decryptChunked(document, data);

    fullSession(session);

    const revision = String(data.revision || 1);

    if (!validRevision(revision)) {
        throw new Error('Stored Harley-MD session revision is invalid.');
    }

    return { session, revision };
}

async function updateSession(reference, snapshot, expectedRevision) {
    if (isModernReference(reference)) {
        return updateModernSession(reference, snapshot, expectedRevision);
    }

    const admin = firebaseAdmin();
    const id = normalizeReference(reference);

    if (!id || !validRevision(expectedRevision)) {
        throw new Error('Invalid Harley-MD session update data.');
    }

    const session = fullSession(snapshot);
    const encrypted = encrypt(session);
    const db = firestore();
    const document = db.collection(COLLECTION).doc(id);
    const payloadId = randomBytes(16).toString('hex');

    let chunkCount;

    try {
        // Upload the complete new payload before switching the parent pointer.
        chunkCount = await writePayload(document, payloadId, encrypted);
    } catch (error) {
        await deletePayload(document, payloadId);
        throw error;
    }

    let result;

    try {
        result = await db.runTransaction(async transaction => {
            const current = await transaction.get(document);

            if (!current.exists || current.data()?.status !== 'active') {
                throw new Error(
                    'Harley-MD session reference was not found or has been revoked.'
                );
            }

            const currentData = current.data();
            const currentRevision = String(currentData.revision || 1);

            if (!validRevision(currentRevision)) {
                throw new Error('Stored Harley-MD session revision is invalid.');
            }

            if (currentRevision !== expectedRevision) {
                return {
                    updated: false,
                    currentRevision
                };
            }

            const nextRevision = (
                BigInt(currentRevision) + 1n
            ).toString();

            transaction.update(document, {
                encryption: encrypted.encryption,
                iv: encrypted.iv,
                tag: encrypted.tag,
                payloadId,
                chunkCount,
                ciphertext: admin.firestore.FieldValue.delete(),
                revision: nextRevision,
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            return {
                updated: true,
                revision: nextRevision,
                oldPayloadId: typeof currentData.payloadId === 'string'
                    ? currentData.payloadId
                    : null
            };
        });
    } catch (error) {
        // A transaction error can be ambiguous. Never delete a payload
        // unless we have confirmed the parent does not point to it.
        try {
            const latest = await document.get();

            if (
                !latest.exists ||
                latest.data()?.payloadId !== payloadId
            ) {
                await deletePayload(document, payloadId);
            }
        } catch (cleanupCheckError) {
            console.error(
                '[SESSION STORE] Could not verify failed update cleanup:',
                cleanupCheckError.message
            );
        }

        throw error;
    }

    if (!result.updated) {
        await deletePayload(document, payloadId);
        return result;
    }

    if (
        result.oldPayloadId &&
        result.oldPayloadId !== payloadId
    ) {
        await deletePayload(document, result.oldPayloadId);
    }

    return {
        updated: true,
        revision: result.revision
    };
}

module.exports = {
    retrieveSession,
    updateSession,
    normalizeReference
};
