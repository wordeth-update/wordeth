/**
 * Google Play verification: how the service account is read from the
 * environment, and what Google's answers come to. No network.
 */
const g = require('../services/googleIap');

const sa = { client_email: 'play@example.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n' };

test('the service account can be pasted as JSON or base64', () => {
    expect(g.parseServiceAccount(JSON.stringify(sa)).client_email).toBe(sa.client_email);
    expect(g.parseServiceAccount(Buffer.from(JSON.stringify(sa)).toString('base64')).client_email).toBe(sa.client_email);
    expect(g.parseServiceAccount('')).toBeNull();
    expect(g.parseServiceAccount('{"foo":1}')).toBeNull();
    expect(g.parseServiceAccount(undefined)).toBeNull();
});

test('a paid product purchase is credited once per order id', () => {
    const p = g.summariseProduct({ purchaseState: 0, orderId: 'GPA.1', purchaseTimeMillis: '1700000000000', quantity: 2, acknowledgementState: 0 }, 'com.wordeth.app.tokens.25', 'tok');
    expect(p).toMatchObject({ purchased: true, pending: false, orderId: 'GPA.1', quantity: 2, environment: 'production', acknowledged: false });
    expect(p.purchasedAt.toISOString()).toBe('2023-11-14T22:13:20.000Z');
});

test('a tester purchase is marked test, a pending one is not credited, and no order id gets a stable stand-in', () => {
    expect(g.summariseProduct({ purchaseState: 0, orderId: 'GPA.2', purchaseType: 0 }, 'p', 'tok').environment).toBe('test');
    expect(g.summariseProduct({ purchaseState: 2, orderId: 'GPA.3' }, 'p', 'tok')).toMatchObject({ purchased: false, pending: true });
    expect(g.summariseProduct({ purchaseState: 1, orderId: 'GPA.4' }, 'p', 'tok').purchased).toBe(false);
    const a = g.summariseProduct({ purchaseState: 0 }, 'p', 'same-token-123456789');
    const b = g.summariseProduct({ purchaseState: 0 }, 'p', 'same-token-123456789');
    expect(a.orderId).toBe(b.orderId);
    expect(a.orderId.startsWith('token:')).toBe(true);
    expect(a.quantity).toBe(1);
});

test('a subscription is live while Google says active, cancelled-to-period-end or in grace, and its period end is in the future', () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    const past = new Date(Date.now() - 86400000).toISOString();
    const base = (state, expiryTime, extra = {}) => g.summariseSubscription({
        subscriptionState: state, latestOrderId: 'GPA.9', startTime: '2026-11-01T00:00:00Z',
        lineItems: [{ productId: 'com.wordeth.app.userplus.monthly', expiryTime, autoRenewingPlan: { autoRenewEnabled: true }, offerDetails: { basePlanId: 'monthly' } }],
        ...extra
    }, 'tok');
    expect(base('SUBSCRIPTION_STATE_ACTIVE', future)).toMatchObject({ live: true, productId: 'com.wordeth.app.userplus.monthly', basePlanId: 'monthly', orderId: 'GPA.9', environment: 'production', willRenew: true });
    expect(base('SUBSCRIPTION_STATE_CANCELED', future).live).toBe(true);
    expect(base('SUBSCRIPTION_STATE_IN_GRACE_PERIOD', future).live).toBe(true);
    expect(base('SUBSCRIPTION_STATE_ACTIVE', past).live).toBe(false);
    expect(base('SUBSCRIPTION_STATE_EXPIRED', future).live).toBe(false);
    expect(base('SUBSCRIPTION_STATE_ON_HOLD', future).live).toBe(false);
    expect(base('SUBSCRIPTION_STATE_ACTIVE', future, { testPurchase: {} }).environment).toBe('test');
    expect(base('SUBSCRIPTION_STATE_ACTIVE', future, { linkedPurchaseToken: 'old' }).linkedPurchaseToken).toBe('old');
});

test('without a service account the server says so instead of calling Google', async () => {
    delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT;
    expect(g.configured()).toBe(false);
    await expect(g.verifyProduct('com.wordeth.app.tokens.25', 'a-purchase-token-long-enough-to-pass')).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
    await expect(g.verifyProduct('com.wordeth.app.tokens.25', 'short')).rejects.toMatchObject({ code: 'MALFORMED_TOKEN' });
    await expect(g.verifyProduct('Bad Id!', 'a-purchase-token-long-enough-to-pass')).rejects.toMatchObject({ code: 'MALFORMED_PRODUCT' });
});
