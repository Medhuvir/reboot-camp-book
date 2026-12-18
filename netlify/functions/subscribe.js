// netlify/functions/subscribe.js
// Server-side proxy for the site's own signup form → Beehiiv's Create
// Subscription API. Keeps the API key off the client. No external
// dependencies: uses Node's built-in fetch.
//
// Env vars (Netlify → Site configuration → Environment variables; locally in .env):
//   BEEHIIV_API_KEY          required
//   BEEHIIV_PUBLICATION_ID   required, starts with pub_
//   BEEHIIV_AUTOMATION_ID    optional, the welcome/ebook automation (aut_...)
//                            new subscribers get enrolled in
//   ALTCHA_HMAC_KEY          optional, any long random string. Signs the spam
//                            check's challenges. If unset, a key derived from
//                            BEEHIIV_API_KEY is used, so the check is on
//                            wherever signups work. Change it to invalidate
//                            all outstanding challenges.
//
// Spam protection is ALTCHA-style proof of work (https://altcha.org), self-
// hosted with no third party, no widget and nothing for visitors to click:
//   GET /api/subscribe  → a signed challenge: find n where
//                         SHA-256(salt + n) = challenge, 0 ≤ n ≤ maxnumber
//   site/signup.js solves it in the background (≈0.4s desktop, 1–3s on a phone) and sends
//   the answer with the signup, which is refused unless the answer is right,
//   the signature is ours, the challenge hasn't expired, and at least
//   MIN_SECONDS passed since it was issued (bots submit instantly).
// The payload format matches the ALTCHA protocol, so the official widget
// could replace signup.js's solver without server changes.

const API_BASE = 'https://api.beehiiv.com/v2';

// Must match the custom field display names in Beehiiv exactly (the API
// matches on display name, not the first_name/last_name merge-tag key).
// Confirmed against the "A Letter from Camp" publication, Sept 2026.
const FIRST_NAME_FIELD = 'First Name';
const LAST_NAME_FIELD = 'Last Name';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}

const crypto = require('crypto');

const ALTCHA_MAX_NUMBER = 200000;    // work factor: avg 100k hashes ≈ 0.4s desktop, 1–3s phone
const ALTCHA_TTL_SECONDS = 30 * 60;  // a challenge is good for 30 minutes
const MIN_SECONDS = 3;               // fastest believable human signup

function altchaKey() {
  if (process.env.ALTCHA_HMAC_KEY) return process.env.ALTCHA_HMAC_KEY;
  if (process.env.BEEHIIV_API_KEY) {
    // One-way and domain-separated: never reveals the Beehiiv key.
    return crypto.createHash('sha256').update('altcha-hmac:' + process.env.BEEHIIV_API_KEY).digest('hex');
  }
  return null;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest('hex');

function createChallenge(key) {
  const now = Math.floor(Date.now() / 1000);
  const salt = `${crypto.randomBytes(12).toString('hex')}?expires=${now + ALTCHA_TTL_SECONDS}&issued=${now}`;
  const number = crypto.randomInt(0, ALTCHA_MAX_NUMBER + 1);
  const challenge = sha256(salt + number);
  return { algorithm: 'SHA-256', challenge, maxnumber: ALTCHA_MAX_NUMBER, salt, signature: hmac(key, challenge) };
}

// Returns null if the solution is good, otherwise a short reason for the log.
function checkSolution(key, payload) {
  let p;
  try {
    p = JSON.parse(Buffer.from(String(payload || ''), 'base64').toString('utf8'));
  } catch (err) {
    return 'unreadable';
  }
  if (!p || p.algorithm !== 'SHA-256' || typeof p.salt !== 'string' || typeof p.challenge !== 'string'
      || typeof p.signature !== 'string' || !Number.isInteger(p.number)) return 'malformed';
  const expected = Buffer.from(hmac(key, p.challenge));
  const given = Buffer.from(p.signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return 'bad-signature';
  if (sha256(p.salt + p.number) !== p.challenge) return 'wrong-answer';
  const params = new URLSearchParams(p.salt.split('?')[1] || '');
  const now = Math.floor(Date.now() / 1000);
  if (!(Number(params.get('expires')) > now)) return 'expired';
  if (!(now - Number(params.get('issued')) >= MIN_SECONDS)) return 'too-fast';
  return null;
}

function clean(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

exports.handler = async function handler(event) {
  if (event.httpMethod === 'GET') {
    const key = altchaKey();
    return json(200, { altcha: key ? createChallenge(key) : null });
  }
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });

  let data;
  try {
    data = JSON.parse(event.body || '{}');
  } catch (err) {
    return json(400, { error: 'Invalid request.' });
  }

  // Honeypot — real visitors never see or fill this field. Pretend it worked.
  if (clean(data.company, 200)) return json(200, { ok: true });

  const email = clean(data.email, 254).toLowerCase();
  const firstName = clean(data.first_name, 100);
  const lastName = clean(data.last_name, 100);

  if (!EMAIL_RE.test(email)) return json(400, { error: 'Please enter a valid email address.' });

  const key = altchaKey();
  if (key) {
    const problem = checkSolution(key, data.altcha);
    if (problem) {
      console.warn('subscribe: spam check failed:', problem);
      return json(400, { error: 'Something went wrong. Please reload the page and try again.' });
    }
  } else {
    console.warn('subscribe: no ALTCHA_HMAC_KEY or BEEHIIV_API_KEY, spam check is off');
  }

  const { BEEHIIV_API_KEY, BEEHIIV_PUBLICATION_ID, BEEHIIV_AUTOMATION_ID } = process.env;
  if (!BEEHIIV_API_KEY || !BEEHIIV_PUBLICATION_ID) {
    console.error('subscribe: BEEHIIV_API_KEY / BEEHIIV_PUBLICATION_ID not set');
    return json(500, { error: 'Signup is temporarily unavailable. Please try again later.' });
  }

  const customFields = [];
  if (firstName) customFields.push({ name: FIRST_NAME_FIELD, value: firstName });
  if (lastName) customFields.push({ name: LAST_NAME_FIELD, value: lastName });

  const payload = {
    email,
    reactivate_existing: false,
    send_welcome_email: false,
    utm_source: 'rebootcampcoaching.com',
    utm_medium: 'website',
    referring_site: clean(data.page, 500) || event.headers.referer || '',
    custom_fields: customFields,
  };
  if (BEEHIIV_AUTOMATION_ID) payload.automation_ids = [BEEHIIV_AUTOMATION_ID];

  try {
    const res = await fetch(`${API_BASE}/publications/${BEEHIIV_PUBLICATION_ID}/subscriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${BEEHIIV_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error(`subscribe: Beehiiv responded ${res.status}`, await res.text());
      return json(502, { error: 'Something went wrong. Please try again in a moment.' });
    }
    return json(200, { ok: true });
  } catch (err) {
    console.error('subscribe:', err);
    return json(502, { error: 'Something went wrong. Please try again in a moment.' });
  }
};
