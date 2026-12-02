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
