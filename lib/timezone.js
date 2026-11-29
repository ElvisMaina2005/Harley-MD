const fs = require('fs');
const path = require('path');

function validTimezone(value) {
    if (typeof value !== 'string' || value.length > 100) return null;
    try {
        return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    } catch {
        return null;
    }
}

function savedTimezone() {
    try {
        const file = path.join(__dirname, '..', 'session', 'harley-timezone.json');
        const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
        return validTimezone(meta.timezone);
    } catch {
        return null;
    }
}

function ownerTimezone(jid) {
    try {
        const match = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(String(jid || ''));

        if (match) {
            const { parsePhoneNumberFromString } = require('libphonenumber-js');
            const moment = require('moment-timezone');

            const phone = parsePhoneNumberFromString('+' + match[1]);
            const country = phone?.isValid() ? phone.country : null;

            if (country) {
                const defaults = {
                    KE: 'Africa/Nairobi',
                    TZ: 'Africa/Dar_es_Salaam',
                    UG: 'Africa/Kampala',
                    GB: 'Europe/London',
                    GG: 'Europe/London',
                    JE: 'Europe/London',
                    IM: 'Europe/London',
                    US: 'America/New_York',
                    CA: 'America/Toronto',
                    AU: 'Australia/Sydney',
                    BR: 'America/Sao_Paulo',
                    RU: 'Europe/Moscow',
                    MX: 'America/Mexico_City',
                    ID: 'Asia/Jakarta',
                    NZ: 'Pacific/Auckland'
                };

                const zones = moment.tz.zonesForCountry(country) || [];
                const selected = defaults[country] || (zones.length ? zones[0] : null);
                const zone = validTimezone(selected);

                if (zone) {
                    return {
                        zone,
                        source: defaults[country] ? 'phone country default' :
                            zones.length === 1 ? 'phone country' : 'estimated country timezone'
                    };
                }
            }
        }
    } catch (error) {
        console.error('[TIMEZONE] Phone country detection failed:', error?.message || 'Error');
    }

    const saved = savedTimezone();
    if (saved) return { zone: saved, source: 'pairing browser fallback' };

    const override = validTimezone(process.env.GREETINGS_TIMEZONE);
    if (override) return { zone: override, source: 'configured fallback' };

    return { zone: 'UTC', source: 'unknown country; UTC fallback' };
}

async function ownerTimezoneForSocket(sock, jid) {
    const value = String(jid || '');

    if (/@(?:hosted\.)?lid$/.test(value)) {
        try {
            const mapping = sock?.signalRepository?.lidMapping;
            if (typeof mapping?.getPNForLID === 'function') {
                const phoneJid = await mapping.getPNForLID(value);

                if (typeof phoneJid === 'string' &&
                    /^\d+(?::\d+)?@(?:s\.whatsapp\.net|hosted)$/.test(phoneJid)) {
                    const normalized = phoneJid
                        .replace(/:\d+@/, '@')
                        .replace(/@hosted$/, '@s.whatsapp.net');

                    return ownerTimezone(normalized);
                }
            }
        } catch (error) {
            console.warn('[TIMEZONE] LID resolution failed:', error?.message || 'Error');
        }
    }

    return ownerTimezone(value);
}

module.exports = { validTimezone, ownerTimezone, ownerTimezoneForSocket };
