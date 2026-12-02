/**
 * Direct encrypted Firestore transport for permanent Harley-MD sessions.
 * Compatible with the Pair Site's remote_sessions/{HM-...} documents.
 */
'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
let adminSdk;
function firebaseAdmin() {
    if (!adminSdk) adminSdk = require('firebase-admin');
    return adminSdk;
}

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'harley-md-session-store';
const COLLECTION = 'remote_sessions';
const PREFIX = 'HARLEY-MD:HM-';
let database;

function normalizeReference(reference) {
    if (typeof reference !== 'string') return null;
    const match = reference.trim().toUpperCase().match(/^(?:HARLEY-MD:)?(HM-[A-Z0-9_-]{12})$/);
    return match ? match[1] : null;
}

function encryptionKey() {
    const value = process.env.SESSION_STORE_ENCRYPTION_KEY || '';
    if (!/^[a-fA-F0-9]{64}$/.test(value)) {
        throw new Error('SESSION_STORE_ENCRYPTION_KEY must be a 64-character hexadecimal key.');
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
        try { credentials = JSON.parse(raw); }
        catch { throw new Error('FIREBASE_SERVICE_ACCOUNT must contain valid service-account JSON.'); }
        if (credentials.private_key) credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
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
        throw new Error('Firebase credentials are missing. Set FIREBASE_SERVICE_ACCOUNT or GOOGLE_APPLICATION_CREDENTIALS.');
    }
    database = app.firestore();
    return database;
}

function encrypt(plaintext) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
        encryption: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64')
    };
}

function decrypt(record) {
    if (!record || record.encryption !== 'aes-256-gcm' ||
        typeof record.iv !== 'string' || typeof record.tag !== 'string' ||
        typeof record.ciphertext !== 'string') {
        throw new Error('Stored Harley-MD session has an invalid encryption record.');
    }
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(record.iv, 'base64'));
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

async function retrieveSession(reference) {
    const id = normalizeReference(reference);
    if (!id) throw new Error('Invalid permanent Harley-MD session reference.');
    const snap = await firestore().collection(COLLECTION).doc(id).get();
    if (!snap.exists || snap.data()?.status !== 'active') {
        throw new Error('Harley-MD session reference was not found or has been revoked.');
    }
    const data = snap.data();
    const session = decrypt(data);
    fullSession(session);
    const revision = String(data.revision || 1);
    if (!validRevision(revision)) throw new Error('Stored Harley-MD session revision is invalid.');
    return { session, revision };
}

async function updateSession(reference, snapshot, expectedRevision) {
    const admin = firebaseAdmin();
    const id = normalizeReference(reference);
    if (!id || !validRevision(expectedRevision)) throw new Error('Invalid Harley-MD session update data.');
    const session = fullSession(snapshot);
    const encrypted = encrypt(session);
    const db = firestore();
    const ref = db.collection(COLLECTION).doc(id);
    return db.runTransaction(async transaction => {
        const current = await transaction.get(ref);
        if (!current.exists || current.data()?.status !== 'active') {
            throw new Error('Harley-MD session reference was not found or has been revoked.');
        }
        const currentRevision = String(current.data().revision || 1);
        if (currentRevision !== expectedRevision) {
            return { updated: false, currentRevision };
        }
        const nextRevision = (BigInt(currentRevision) + 1n).toString();
        transaction.update(ref, {
            ...encrypted,
            revision: nextRevision,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        return { updated: true, revision: nextRevision };
    });
}

module.exports = { retrieveSession, updateSession, normalizeReference };
