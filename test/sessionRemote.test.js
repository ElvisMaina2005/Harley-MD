const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeReference } = require('../session-remote');

test('accepts the Pair Site short reference and legacy prefixed spelling', () => {
    assert.equal(normalizeReference('HM-ABCDEF123456'), 'HM-ABCDEF123456');
    assert.equal(normalizeReference('HARLEY-MD:HM-ABCDEF123456'), 'HM-ABCDEF123456');
});

test('rejects malformed or wrong-length references', () => {
    assert.equal(normalizeReference('HM-ABCDEF12345'), null);
    assert.equal(normalizeReference('HM-ABCDEF1234567'), null);
    assert.equal(normalizeReference('HARLEY-MD:HM-' + 'A'.repeat(32)), null);
    assert.equal(normalizeReference(''), null);
});

// Modern Private Config API transport tests.
const axios = require('axios');
const { retrieveSession, updateSession } = require('../session-remote');

const modernReference = `HM1_${'a'.repeat(32)}_${'b'.repeat(64)}`;

function testSnapshot() {
    const credentials = Buffer.from(
        JSON.stringify({ registered: true })
    ).toString('base64');

    return Buffer.from(JSON.stringify({
        version: 1,
        format: 'baileys-multi-file',
        files: {
            'creds.json': credentials
        }
    })).toString('base64');
}

function configureTestApi(t) {
    const previousUrl = process.env.PRIVATE_CONFIG_API_URL;
    process.env.PRIVATE_CONFIG_API_URL = 'http://127.0.0.1:3000';

    t.after(() => {
        if (previousUrl === undefined) {
            delete process.env.PRIVATE_CONFIG_API_URL;
        } else {
            process.env.PRIVATE_CONFIG_API_URL = previousUrl;
        }
    });
}

test('modern retrieval uses the Private Config API bearer reference', async (t) => {
    configureTestApi(t);

    const originalPost = axios.post;

    t.after(() => {
        axios.post = originalPost;
    });

    const snapshot = testSnapshot();

    axios.post = async (url, body, config) => {
        assert.equal(url, 'http://127.0.0.1:3000/api/sessions/retrieve');
        assert.deepEqual(body, {});
        assert.equal(
            config.headers.Authorization,
            `Bearer ${modernReference}`
        );

        return {
            data: {
                ok: true,
                session: snapshot,
                revision: '1'
            }
        };
    };

    const result = await retrieveSession(modernReference);

    assert.deepEqual(result, {
        session: snapshot,
        revision: '1'
    });
});

test('modern update accepts a successful API response', async (t) => {
    configureTestApi(t);

    const originalPut = axios.put;

    t.after(() => {
        axios.put = originalPut;
    });

    const snapshot = testSnapshot();

    axios.put = async (url, body, config) => {
        assert.equal(url, 'http://127.0.0.1:3000/api/sessions/update');
        assert.equal(body.snapshot, snapshot);
        assert.equal(body.expectedRevision, '1');
        assert.equal(
            config.headers.Authorization,
            `Bearer ${modernReference}`
        );

        return {
            data: {
                ok: true,
                updated: true,
                revision: '2'
            }
        };
    };

    const result = await updateSession(modernReference, snapshot, '1');

    assert.deepEqual(result, {
        updated: true,
        revision: '2'
    });
});

test('modern update treats HTTP 409 as a revision conflict', async (t) => {
    configureTestApi(t);

    const originalPut = axios.put;

    t.after(() => {
        axios.put = originalPut;
    });

    axios.put = async () => {
        const error = new Error('Conflict');
        error.response = { status: 409 };
        throw error;
    };

    const result = await updateSession(
        modernReference,
        testSnapshot(),
        '1'
    );

    assert.deepEqual(result, { updated: false });
});

test('modern retrieval sanitizes API errors and hides the reference', async (t) => {
    configureTestApi(t);

    const originalPost = axios.post;

    t.after(() => {
        axios.post = originalPost;
    });

    axios.post = async () => {
        const error = new Error('Sensitive request details');
        error.code = 'ECONNRESET';
        error.config = {
            headers: {
                Authorization: `Bearer ${modernReference}`
            }
        };
        throw error;
    };

    await assert.rejects(
        retrieveSession(modernReference),
        (error) => {
            assert.match(error.message, /ECONNRESET/);
            assert.equal(error.message.includes(modernReference), false);
            assert.equal(error.message.includes('Sensitive'), false);
            return true;
        }
    );
});
