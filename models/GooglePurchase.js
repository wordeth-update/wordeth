'use strict';

const mongoose = require('mongoose');

/**
 * One row per Google Play order ever credited: a token pack bought once,
 * or one billing period of a subscription. The unique index on orderId is
 * what makes crediting idempotent, exactly as ApplePurchase does for Apple.
 */
const googlePurchaseSchema = new mongoose.Schema({
    orderId: { type: String, required: true, unique: true, index: true },
    purchaseToken: { type: String, required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    productId: { type: String, required: true },
    quantity: { type: Number, default: 1 },
    tokens: { type: Number, required: true },
    environment: { type: String, enum: ['test', 'production'], required: true }
}, { timestamps: true });

module.exports = mongoose.models.GooglePurchase || mongoose.model('GooglePurchase', googlePurchaseSchema);
