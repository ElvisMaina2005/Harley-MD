const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const MARKER = 'harley-session-fingerprint.json';
const PERMANENT_REFERENCE = /^(?:(?:HARLEY-MD:)?HM-[A-Z0-9_-]{12}|HM1_[A-F0-9]{32}_[A-F0-9]{64})$/i;

const {
    writeMarker,
    snapshotFingerprint,
    exportLocalSnapshot,
    validatePayload
} = require('./session-import');

const remote = require('./session-remote');

function validRevision(value) {
    return typeof value === 'string' &&
        /^[1-9][0-9]*$/.test(value);
}

function createSessionSync({
    state,
    saveCreds,
    sessionId,
    directory = path.resolve(__dirname, 'session'),
    debounceMs = 5000,
    minIntervalMs = 60000,
    onError,
    remoteClient = remote
}) {
    if (
        typeof sessionId !== 'string' ||
        !PERMANENT_REFERENCE.test(sessionId)
    ) {
        return null;
    }

    if (
        !state?.creds ||
        state.creds.registered !== true ||
        !state.keys ||
        typeof state.keys.set !== 'function' ||
        typeof saveCreds !== 'function'
    ) {
        throw new Error(
            'Permanent session synchronization received incomplete Baileys authentication state.'
        );
    }

    const hash = createHash('sha256')
        .update(sessionId)
        .digest('hex');

    const markerPath = path.join(directory, MARKER);

    let marker;

    try {
        marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    } catch {
        throw new Error(
            'Permanent session synchronization marker is missing or invalid.'
        );
    }

    if (
        marker?.sha256 !== hash ||
        !validRevision(marker.revision) ||
        typeof marker.snapshotSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(marker.snapshotSha256)
    ) {
        throw new Error(
            'Permanent session synchronization marker does not match this session.'
        );
    }

    let revision = marker.revision;
    let snapshotHash = marker.snapshotSha256;

    let pendingWrites = 0;
    let dirty = false;
    let running = false;
    let stopped = false;
    let timer = null;
    let activeRun = Promise.resolve();
    let retryAttempt = 0;
    let lastError = null;
    let lastSyncAt = 0;

    function report(error) {
        lastError = error;

        if (typeof onError === 'function') {
            try {
                onError(error);
            } catch {
                console.warn(
                    '[SESSION SYNC] Error callback failed.'
                );
            }
        } else {
            console.warn(
                '[SESSION SYNC]',
                error.message
            );
        }
    }

    function schedule(delay = debounceMs) {
        if (stopped) return;

        dirty = true;

        if (timer) clearTimeout(timer);

        const runAt = () => {
            timer = null;

            if (stopped) return;

            const intervalRemaining = lastSyncAt
                ? Math.max(
                    0,
                    lastSyncAt + minIntervalMs - Date.now()
                )
                : 0;

            if (intervalRemaining > 0) {
                schedule(intervalRemaining);
                return;
            }

            void pump();
        };

        const intervalRemaining = lastSyncAt
            ? Math.max(
                0,
                lastSyncAt + minIntervalMs - Date.now()
            )
            : 0;

        timer = setTimeout(
            runAt,
            Math.max(delay, intervalRemaining)
        );

        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    }

    function trackWrite(operation) {
        pendingWrites++;

        let result;

        try {
            result = operation();
        } catch (error) {
            pendingWrites--;
            throw error;
        }

        return Promise.resolve(result)
            .then(value => {
                schedule();
                return value;
            })
            .finally(() => {
                pendingWrites--;
            });
    }

    async function waitForWrites() {
        const deadline = Date.now() + 30000;

        while (pendingWrites > 0) {
            if (Date.now() >= deadline) {
                throw new Error(
                    'Timed out waiting for local authentication writes.'
                );
            }

            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }

    async function buildSnapshot() {
        const snapshot = exportLocalSnapshot(directory);

        let payload;

        try {
            payload = JSON.parse(
                Buffer.from(snapshot, 'base64').toString('utf8')
            );
        } catch {
            throw new Error(
                'Local authentication snapshot could not be decoded.'
            );
        }

        validatePayload(payload);

        return {
            snapshot,
            fingerprint: snapshotFingerprint(snapshot)
        };
    }

    async function synchronize() {
        await waitForWrites();

        const local = await buildSnapshot();

        if (local.fingerprint === snapshotHash) {
            return;
        }

        const result = await remoteClient.updateSession(
            sessionId,
            local.snapshot,
            revision
        );

        if (!result.updated) {
            // The previous update may have succeeded even if its response was lost.
            // Retrieve the remote copy before deciding whether this is a real conflict.
            const current = await remoteClient.retrieveSession(sessionId);

            const remoteFingerprint = snapshotFingerprint(current.session);

            if (remoteFingerprint === local.fingerprint) {
                writeMarker(
                    directory,
                    hash,
                    current.revision,
                    local.fingerprint
                );

                revision = current.revision;
                snapshotHash = local.fingerprint;
                retryAttempt = 0;
                lastError = null;
                lastSyncAt = Date.now();

                console.log(
                    '[SESSION SYNC] Previously accepted update confirmed remotely.'
                );

                return;
            }

            stopped = true;
            dirty = false;

            throw new Error(
                'Permanent session revision conflict. Remote synchronization stopped to protect authentication data.'
            );
        }

        // Persist the new revision only after Firestore confirms the update.
        writeMarker(
            directory,
            hash,
            result.revision,
            local.fingerprint
        );

        revision = result.revision;
        snapshotHash = local.fingerprint;
        retryAttempt = 0;
        lastError = null;
        lastSyncAt = Date.now();

        console.log(
            '[SESSION SYNC] Harley-MD authentication synchronized.'
        );
    }

    function pump() {
        if (stopped) return Promise.resolve();
        if (running) return activeRun;

        running = true;

        activeRun = (async () => {
            try {
                if (dirty && !stopped) {
                    dirty = false;
                    await synchronize();
                }
            } catch (error) {
                report(error);

                if (!stopped) {
                    dirty = true;
                    retryAttempt++;

                    const delay = Math.min(
                        5000 * (2 ** Math.min(retryAttempt - 1, 6)),
                        300000
                    );

                    schedule(delay);
                }
            } finally {
                running = false;

                if (dirty && !stopped && !timer) {
                    schedule();
                }
            }
        })();

        return activeRun;
    }

    const originalSet = state.keys.set.bind(state.keys);

    state.keys.set = data =>
        trackWrite(() => originalSet(data));

    const trackedSaveCreds = () =>
        trackWrite(() => saveCreds());

    // Detect local changes made after the importer completed.
    void buildSnapshot()
        .then(local => {
            if (local.fingerprint !== snapshotHash) {
                schedule(0);
            }
        })
        .catch(report);

    return {
        saveCreds: trackedSaveCreds,

        flush: async () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }

            if (stopped) {
                if (running) await activeRun;
                if (lastError) throw lastError;
                return;
            }

            dirty = true;

            while (true) {
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }

                if (running) {
                    await activeRun;
                } else if (dirty) {
                    await pump();
                } else {
                    break;
                }

                if (lastError) throw lastError;

                if (!running && !dirty && pendingWrites === 0) {
                    break;
                }
            }

            if (lastError) throw lastError;
        },

        stop: () => {
            stopped = true;
            dirty = false;

            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        },

        getStatus: () => ({
            revision,
            pendingWrites,
            syncing: running,
            stopped,
            lastError: lastError?.message || null
        })
    };
}

module.exports = { createSessionSync };
