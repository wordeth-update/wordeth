const mongoose = require('mongoose');
const Subscription = require('../models/Subscription');

// routes/subscriptions.js merges store facts into `metadata` this way; the
// field is a Mongoose Map, and spreading the Map itself broke the save.
function mergeMetadata(sub, extra) {
    const current = sub.metadata instanceof Map ? Object.fromEntries(sub.metadata) : (sub.metadata || {});
    sub.metadata = { ...current, ...extra };
}

describe('Subscription.metadata merge', () => {
    const base = () => new Subscription({ userId: new mongoose.Types.ObjectId(), planId: new mongoose.Types.ObjectId(), provider: 'google', billingCycle: 'monthly' });

    test('spreading the Map directly fails validation (the bug)', () => {
        const sub = base();
        sub.metadata = { ...(sub.metadata || {}), environment: 'test' };
        const err = sub.validateSync();
        expect(err && err.errors.metadata).toBeTruthy();
    });

    test('merging the entries keeps old keys and validates', () => {
        const sub = base();
        sub.metadata = { productId: 'com.wordeth.app.userplus.monthly' };
        mergeMetadata(sub, { environment: 'test', googleState: 'SUBSCRIPTION_STATE_ACTIVE' });
        expect(sub.validateSync()).toBeUndefined();
        expect(sub.metadata.get('productId')).toBe('com.wordeth.app.userplus.monthly');
        expect(sub.metadata.get('environment')).toBe('test');
        expect(sub.metadata.get('googleState')).toBe('SUBSCRIPTION_STATE_ACTIVE');
    });
});
