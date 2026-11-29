const axios = require('axios'); 

const API_BASE = 'https://harley-md-pair.onrender.com/api';
const REQUEST_TIMEOUT_MS = 30000;

function getConfig(reference) {
    if (
        typeof reference !== 'string' ||
        !/^HARLEY-MD:HM-[A-Za-z0-9_-]{32}$/.test(reference)
    ) {
        throw new Error('Invalid permanent Harley-MD session reference.');
    }

    const secret = process.env.BOT_API_SECRET;

    if (typeof secret !== 'string' || !secret.trim()) {
        throw new Error('BOT_API_SECRET is not configured.');
    }

    return {
        headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/json'
        },
        timeout: REQUEST_TIMEOUT_MS,
        maxContentLength: 15 * 1024 * 1024,
        maxBodyLength: 10 * 1024 * 1024
    };
}

function safeHttpError(operation, error) {
    const status = error?.response?.status;
    const code = error?.code;

    if (status) {
        return new Error(
            `Harley-MD session ${operation} failed (HTTP ${status}).`
        );
    }

    if (code === 'ECONNABORTED') {
        return new Error(
            `Harley-MD session ${operation} timed out.`
        );
    }

    return new Error(
        `Harley-MD session ${operation} failed due to a network error.`
    );
}

function validRevision(value) {
    return typeof value === 'string' &&
        /^[1-9][0-9]*$/.test(value);
}

async function retrieveSession(reference) {
    const config = getConfig(reference);

    let response;

    try {
        response = await axios.post(
            `${API_BASE}/sessions/retrieve`,
            { reference },
            config
        );
    } catch (error) {
        throw safeHttpError('retrieval', error);
    }

    const session = response.data?.session;
    const revision = response.data?.revision;

    if (
        typeof session !== 'string' ||
        !session ||
        !validRevision(revision)
    ) {
        throw new Error(
            'Harley-MD returned an invalid session response.'
        );
    }

    return { session, revision };
}

async function updateSession(reference, snapshot, expectedRevision) {
    const config = getConfig(reference);

    if (
        typeof snapshot !== 'string' ||
        !snapshot ||
        !validRevision(expectedRevision)
    ) {
        throw new Error('Invalid Harley-MD session update data.');
    }

    try {
        const response = await axios.put(
            `${API_BASE}/sessions/update`,
            {
                reference,
                snapshot,
                expectedRevision
            },
            config
        );

        const revision = response.data?.revision;

        if (
            response.data?.updated !== true ||
            !validRevision(revision)
        ) {
            throw new Error(
                'Harley-MD returned an invalid session update response.'
            );
        }

        return {
            updated: true,
            revision
        };
    } catch (error) {
        if (error?.response?.status === 409) {
            const currentRevision =
                error.response.data?.currentRevision;

            if (
                currentRevision !== null &&
                currentRevision !== undefined &&
                !validRevision(currentRevision)
            ) {
                throw new Error(
                    'Harley-MD returned an invalid revision conflict response.'
                );
            }

            return {
                updated: false,
                currentRevision: currentRevision ?? null
            };
        }

        if (
            error.message ===
            'Harley-MD returned an invalid session update response.'
        ) {
            throw error;
        }

        throw safeHttpError('update', error);
    }
}

module.exports = {
    retrieveSession,
    updateSession
};
