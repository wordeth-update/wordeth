'use strict';

/**
 * Google Play purchase verification.
 *
 * Android hands the app a purchase token. Unlike Apple's signed
 * transaction, the token proves nothing on its own: the server asks Google
 * Play's Developer API what it stands for, and only Google's answer
 * decides what is credited. The call is signed with a service account the
 * Play Console has been told to trust.
 *
 * Settings, by name:
 *   GOOGLE_PLAY_SERVICE_ACCOUNT  the service account's JSON key, pasted whole
 *                                or base64-encoded (both work).
 *   ANDROID_PACKAGE              the app's package, com.wordeth.app by default.
 */

const crypto = require('crypto');
const axios = require('axios');
const jwt = require('jsonwebtoken');

const PACKAGE = process.env.ANDROID_PACKAGE || 'com.wordeth.app';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

function fail(message, code, cause) {
    const err = new Error(message);
    err.code = code;
    if (cause) err.cause = cause;
    return err;
}

/** The service account from the environment, whichever way it was pasted. Null when unset. */
function parseServiceAccount(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const text = raw.trim();
    let obj = null;
    for (const candidate of [text, Buffer.from(text, 'base64').toString('utf8')]) {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && parsed.client_email && parsed.private_key) { obj = parsed; break; }
        } catch { /* try the other form */ }
    }
    return obj;
}

let account;
function serviceAccount() {
    if (account === undefined) account = parseServiceAccount(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT);
    return account;
}

/** True when the server has been given a service account. */
function configured() {
    return !!serviceAccount();
}

let cached = { token: null, expiresAt: 0 };
async function accessToken() {
    const sa = serviceAccount();
    if (!sa) throw fail('Google Play purchases are not set up on the server.', 'NOT_CONFIGURED');
    if (cached.token && cached.expiresAt > Date.now() + 60 * 1000) return cached.token;
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign(
        { iss: sa.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 },
        sa.private_key,
        { algorithm: 'RS256' }
    );
    let r;
    try {
        r = await axios.post(TOKEN_URL, new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion
        }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 });
    } catch (e) {
        throw fail('Google could not be reached to check the purchase.', 'GOOGLE_UNREACHABLE', e);
    }
    cached = { token: r.data.access_token, expiresAt: Date.now() + (Number(r.data.expires_in) || 3600) * 1000 };
    return cached.token;
}

async function call(path) {
    const token = await accessToken();
    try {
        const r = await axios.get(`${API}/${encodeURIComponent(PACKAGE)}/${path}`, {
            headers: { Authorization: `Bearer ${token}` }, timeout: 15000
        });
        return r.data;
    } catch (e) {
        const status = e.response && e.response.status;
        if (status === 404 || status === 400) throw fail('That purchase could not be verified with Google.', 'VERIFICATION_FAILED', e);
        if (status === 401 || status === 403) throw fail('The server is not allowed to check Google purchases yet.', 'NOT_AUTHORISED', e);
        throw fail('Google could not be reached to check the purchase.', 'GOOGLE_UNREACHABLE', e);
    }
}

function checkToken(purchaseToken) {
    if (typeof purchaseToken !== 'string' || purchaseToken.length < 20 || purchaseToken.length > 4096) {
        throw fail('That purchase could not be read.', 'MALFORMED_TOKEN');
    }
}

/** A stable id for a purchase Google reported without an order id (some test purchases). */
function fallbackId(purchaseToken) {
    return 'token:' + crypto.createHash('sha256').update(purchaseToken).digest('hex').slice(0, 32);
}

/**
 * What a one-off product purchase comes to, from Google's answer.
 * purchaseState: 0 purchased, 1 cancelled, 2 pending.
 * purchaseType: 0 test (licence tester), 1 promo, 2 rewarded; absent for a real sale.
 */
function summariseProduct(data, productId, purchaseToken) {
    const state = Number(data.purchaseState);
    return {
        productId,
        purchased: state === 0,
        pending: state === 2,
        orderId: data.orderId ? String(data.orderId) : fallbackId(purchaseToken),
        quantity: Math.max(1, Math.min(10, Number(data.quantity) || 1)),
        purchasedAt: data.purchaseTimeMillis ? new Date(Number(data.purchaseTimeMillis)) : new Date(),
        environment: data.purchaseType === 0 ? 'test' : 'production',
        acknowledged: Number(data.acknowledgementState) === 1,
        regionCode: data.regionCode || null
    };
}

/**
 * What a subscription purchase comes to, from Google's answer (subscriptions v2).
 * Live while Google says ACTIVE, CANCELED (runs to the period end) or IN_GRACE_PERIOD.
 */
function summariseSubscription(data, purchaseToken) {
    const line = (data.lineItems || [])[0] || {};
    const state = String(data.subscriptionState || '');
    const expiresAt = line.expiryTime ? new Date(line.expiryTime) : null;
    const liveStates = new Set(['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_CANCELED', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD']);
    return {
        productId: line.productId || null,
        basePlanId: line.offerDetails && line.offerDetails.basePlanId ? line.offerDetails.basePlanId : null,
        state,
        live: liveStates.has(state) && !!expiresAt && expiresAt.getTime() > Date.now(),
        expiresAt,
        startedAt: data.startTime ? new Date(data.startTime) : new Date(),
        orderId: data.latestOrderId ? String(data.latestOrderId) : fallbackId(purchaseToken),
        linkedPurchaseToken: data.linkedPurchaseToken || null,
        environment: data.testPurchase ? 'test' : 'production',
        acknowledged: Number(data.acknowledgementState) === 1,
        willRenew: !!(line.autoRenewingPlan && line.autoRenewingPlan.autoRenewEnabled)
    };
}

/** Ask Google about a one-off product purchase. Throws when it is not a real, paid purchase of that product. */
async function verifyProduct(productId, purchaseToken) {
    checkToken(purchaseToken);
    if (typeof productId !== 'string' || !/^[a-z0-9_.]{1,80}$/.test(productId)) throw fail('That product id could not be read.', 'MALFORMED_PRODUCT');
    const data = await call(`purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`);
    return summariseProduct(data, productId, purchaseToken);
}

/** Ask Google about a subscription purchase. */
async function verifySubscription(purchaseToken) {
    checkToken(purchaseToken);
    const data = await call(`purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`);
    return summariseSubscription(data, purchaseToken);
}

module.exports = { configured, parseServiceAccount, summariseProduct, summariseSubscription, verifyProduct, verifySubscription, PACKAGE };
