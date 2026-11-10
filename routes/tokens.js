const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const User = require('../models/User');
const TokenLedger = require('../models/TokenLedger');
const EventsLedger = require('../models/EventsLedger');

const { TOKEN_PACKS, CASHOUT_RATE: TOKEN_CASHOUT_RATE, packById, packByProductId, publicPacks, dollarsFor } = require('../services/tokenPacks');

router.get('/balance', auth, async (req, res) => {
    try {
        const user = req.user;
        const response = {
            tokenBalance: user.tokenBalance || 0
        };
        // Anyone can earn: a host charging at the door as much as an artist.
        response.tokenEarnings = user.tokenEarnings || 0;
        response.earningsValue = dollarsFor(user.tokenEarnings || 0);
        response.cashoutRate = TOKEN_CASHOUT_RATE;
        res.json(response);
    } catch (error) {
        console.error('Error fetching token balance:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

router.post('/grant', auth, require('../middleware/limits').grant, async (req, res) => {
    try {
        if (req.user.role !== 'ADMIN') {
            return res.status(403).json({ message: 'Admin access required' });
        }

        const { userId, reason } = req.body;
        const amount = Number(req.body.amount);
        if (!userId || !Number.isInteger(amount) || amount <= 0 || amount > 100000) {
            return res.status(400).json({ message: 'userId and a whole amount between 1 and 100000 are required' });
        }

        const targetUser = await User.findById(userId);
        if (!targetUser) {
            return res.status(404).json({ message: 'User not found' });
        }

        const balanceBefore = targetUser.tokenBalance || 0;
        targetUser.tokenBalance = balanceBefore + amount;
        await targetUser.save();

        await TokenLedger.create({
            userId: targetUser._id,
            type: 'monthly_grant',
            amount: amount,
            balanceBefore,
            balanceAfter: targetUser.tokenBalance,
            metadata: { reason: reason || 'monthly_grant', grantedBy: req.user._id }
        });
        require('../services/realtime').emitToUser(targetUser._id, 'token-balance', { balance: targetUser.tokenBalance, delta: amount, reason: 'grant' });

        await EventsLedger.create({
            actorId: req.user._id,
            actorType: 'admin',
            eventType: 'token_grant',
            resourceType: 'user',
            resourceId: targetUser._id,
            amount,
            description: `Granted ${amount} tokens to user ${targetUser.name}`,
            metadata: { reason: reason || 'monthly_grant', targetUserId: targetUser._id.toString() }
        });

        res.json({
            message: 'Tokens granted successfully',
            userId: targetUser._id,
            amount,
            newBalance: targetUser.tokenBalance
        });
    } catch (error) {
        console.error('Error granting tokens:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

/**
 * The catalogue, so a client can show prices without hard-coding them.
 */
router.get('/packs', (req, res) => {
    res.json({ packs: publicPacks() });
});

/**
 * Credit a pack bought through Apple's in-app purchase.
 *
 * The phone sends the signed transaction StoreKit gave it. The signature is
 * checked against Apple's root certificates before anything is credited, and
 * the transaction id is written with a unique index, so replaying the same
 * purchase credits nothing the second time.
 */
router.post('/apple-purchase', auth, require('../middleware/limits').applePurchase, async (req, res) => {
    const { verifyTransaction } = require('../services/appleIap');
    const ApplePurchase = require('../models/ApplePurchase');
    try {
        let verified;
        try {
            verified = await verifyTransaction(req.body && req.body.transaction);
        } catch (e) {
            console.warn('[iap] verification failed:', e.code || e.message);
            return res.status(400).json({ message: e.message || 'That purchase could not be verified.', code: e.code || 'VERIFICATION_FAILED' });
        }
        const { payload, environment } = verified;
        const pack = packByProductId(payload.productId);
        if (!pack) {
            return res.status(400).json({ message: 'That product is not a token pack.', code: 'UNKNOWN_PRODUCT' });
        }
        const transactionId = String(payload.transactionId);
        const quantity = Math.max(1, Math.min(10, Number(payload.quantity) || 1));
        const tokens = pack.tokens * quantity;
        // What was actually charged. Apple's store price need not equal the
        // website's (the 60 pack is $4.99 in the App Store and $4.49 on the
        // web), and StoreKit 2 transactions carry the price in thousandths
        // of the currency unit. Fall back to the website price only when a
        // transaction predates that field.
        const paid = typeof payload.price === 'number' && payload.price > 0
            ? Math.round(payload.price / 10) / 100
            : pack.price * quantity;
        const currency = typeof payload.currency === 'string' ? payload.currency : 'USD';

        // Claim the transaction first: the unique index makes a replay a no-op.
        try {
            await ApplePurchase.create({
                transactionId,
                originalTransactionId: payload.originalTransactionId ? String(payload.originalTransactionId) : null,
                userId: req.user._id,
                productId: payload.productId,
                quantity,
                tokens,
                environment
            });
        } catch (e) {
            if (e && e.code === 11000) {
                const user = await User.findById(req.user._id).select('tokenBalance');
                return res.json({ message: 'Already credited.', alreadyCredited: true, tokens: 0, newBalance: user ? user.tokenBalance || 0 : 0 });
            }
            throw e;
        }

        const user = await User.findById(req.user._id);
        const balanceBefore = user.tokenBalance || 0;
        user.tokenBalance = balanceBefore + tokens;
        await user.save();

        await TokenLedger.create({
            userId: user._id,
            type: 'pack_purchase',
            amount: tokens,
            balanceBefore,
            balanceAfter: user.tokenBalance,
            metadata: { packId: pack.id, price: paid, currency, tokensReceived: tokens, source: 'apple', transactionId, environment }
        });
        await EventsLedger.create({
            actorId: user._id,
            actorType: 'user',
            eventType: 'token_pack_purchase',
            resourceType: 'token_pack',
            amount: paid,
            description: `Purchased ${tokens} tokens via Apple`,
            metadata: { packId: pack.id, tokens, price: paid, currency, source: 'apple', environment }
        });

        try {
            require('../services/realtime').emitToUser(user._id, 'token-balance', { balance: user.tokenBalance, delta: tokens, reason: 'purchase' });
        } catch { /* the balance still returns below */ }

        res.json({ message: 'Tokens added.', tokens, newBalance: user.tokenBalance });
    } catch (error) {
        console.error('Error crediting Apple purchase:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

/**
 * A token pack bought on Android. The phone sends Google's purchase token
 * and the product it bought; the server asks Google Play what the token
 * stands for and credits only what Google confirms. One row per order id,
 * so a retry or a replay credits nothing twice.
 */
router.post('/google-purchase', auth, require('../middleware/limits').googlePurchase, async (req, res) => {
    const googleIap = require('../services/googleIap');
    const GooglePurchase = require('../models/GooglePurchase');
    try {
        const productId = req.body && req.body.productId;
        const purchaseToken = req.body && req.body.purchaseToken;
        const pack = packByProductId(productId);
        if (!pack) {
            return res.status(400).json({ message: 'That product is not a token pack.', code: 'UNKNOWN_PRODUCT' });
        }
        let verified;
        try {
            verified = await googleIap.verifyProduct(productId, purchaseToken);
        } catch (e) {
            console.warn('[iap] google verification failed:', e.code || e.message);
            const status = e.code === 'NOT_CONFIGURED' || e.code === 'NOT_AUTHORISED' || e.code === 'GOOGLE_UNREACHABLE' ? 503 : 400;
            return res.status(status).json({ message: e.message || 'That purchase could not be verified.', code: e.code || 'VERIFICATION_FAILED' });
        }
        if (verified.pending) {
            return res.status(409).json({ message: 'Google is still completing that purchase. The tokens land once it clears.', code: 'PENDING' });
        }
        if (!verified.purchased) {
            return res.status(400).json({ message: 'Google reports that purchase as cancelled.', code: 'NOT_PURCHASED' });
        }
        const { orderId, quantity, environment } = verified;
        const tokens = pack.tokens * quantity;
        // Google's answer carries no price, so the website's pack price stands in.
        const paid = pack.price * quantity;
        const currency = 'USD';

        // Claim the order first: the unique index makes a replay a no-op.
        try {
            await GooglePurchase.create({
                orderId,
                purchaseToken,
                userId: req.user._id,
                productId,
                quantity,
                tokens,
                environment
            });
        } catch (e) {
            if (e && e.code === 11000) {
                const user = await User.findById(req.user._id).select('tokenBalance');
                return res.json({ message: 'Already credited.', alreadyCredited: true, tokens: 0, newBalance: user ? user.tokenBalance || 0 : 0 });
            }
            throw e;
        }

        const user = await User.findById(req.user._id);
        const balanceBefore = user.tokenBalance || 0;
        user.tokenBalance = balanceBefore + tokens;
        await user.save();

        await TokenLedger.create({
            userId: user._id,
            type: 'pack_purchase',
            amount: tokens,
            balanceBefore,
            balanceAfter: user.tokenBalance,
            metadata: { packId: pack.id, price: paid, currency, tokensReceived: tokens, source: 'google', orderId, environment, regionCode: verified.regionCode }
        });
        await EventsLedger.create({
            actorId: user._id,
            actorType: 'user',
            eventType: 'token_pack_purchase',
            resourceType: 'token_pack',
            amount: paid,
            description: `Purchased ${tokens} tokens via Google Play`,
            metadata: { packId: pack.id, tokens, price: paid, currency, source: 'google', environment }
        });

        try {
            require('../services/realtime').emitToUser(user._id, 'token-balance', { balance: user.tokenBalance, delta: tokens, reason: 'purchase' });
        } catch { /* the balance still returns below */ }

        res.json({ message: 'Tokens added.', tokens, newBalance: user.tokenBalance });
    } catch (error) {
        console.error('Error crediting Google purchase:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

/**
 * Legacy: credited a pack with no payment at all. Admin-only now; the web
 * buys through Stripe and the app through Apple or Google.
 */
router.post('/purchase-pack', auth, async (req, res) => {
    try {
        if (req.user.role !== 'ADMIN') {
            return res.status(403).json({ message: 'Token packs are bought in the app or on the website.', code: 'USE_STORE' });
        }
        const { packId } = req.body;
        const pack = packById(packId);
        if (!pack) {
            return res.status(400).json({ message: 'Invalid pack. Available packs: ' + TOKEN_PACKS.map(p => p.id).join(', ') });
        }

        const user = await User.findById(req.user._id);
        const balanceBefore = user.tokenBalance || 0;
        user.tokenBalance = balanceBefore + pack.tokens;
        await user.save();

        await TokenLedger.create({
            userId: user._id,
            type: 'pack_purchase',
            amount: pack.tokens,
            balanceBefore,
            balanceAfter: user.tokenBalance,
            metadata: { packId: pack.id, price: pack.price, tokensReceived: pack.tokens }
        });

        await EventsLedger.create({
            actorId: user._id,
            actorType: 'user',
            eventType: 'token_pack_purchase',
            resourceType: 'token_pack',
            amount: pack.price,
            description: `Purchased ${pack.tokens} tokens for $${pack.price}`,
            metadata: { packId: pack.id, tokens: pack.tokens, price: pack.price }
        });

        res.json({
            message: 'Token pack purchased successfully',
            pack: { id: pack.id, tokens: pack.tokens, price: pack.price },
            newBalance: user.tokenBalance
        });
    } catch (error) {
        console.error('Error purchasing token pack:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

router.get('/history', auth, async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        const skip = (page - 1) * limit;

        const filter = { userId: req.user._id };
        if (req.query.type) {
            filter.type = req.query.type;
        }

        const [transactions, total] = await Promise.all([
            TokenLedger.find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            TokenLedger.countDocuments(filter)
        ]);

        res.json({
            transactions,
            pagination: {
                page,
                limit,
                total,
                pages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error('Error fetching token history:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

router.post('/payout', auth, async (req, res) => {
    try {
        if (req.user.role !== 'ADMIN') {
            return res.status(403).json({ message: 'Admin access required' });
        }

        const { creatorId } = req.body;

        let creators;
        if (creatorId) {
            const creator = await User.findById(creatorId);
            if (!creator) {
                return res.status(404).json({ message: 'Creator not found' });
            }
            creators = [creator];
        } else {
            creators = await User.find({
                tokenEarnings: { $gt: 0 },
                accountType: { $in: ['artist', 'designer', 'label'] }
            });
        }

        const payouts = [];
        for (const creator of creators) {
            if ((creator.tokenEarnings || 0) <= 0) continue;

            const tokensToPayOut = creator.tokenEarnings;
            const payoutAmount = Math.round(tokensToPayOut * TOKEN_CASHOUT_RATE * 100) / 100;

            const balanceBefore = creator.tokenEarnings;
            creator.tokenEarnings = 0;
            await creator.save();

            await TokenLedger.create({
                userId: creator._id,
                type: 'creator_payout',
                amount: -tokensToPayOut,
                balanceBefore,
                balanceAfter: 0,
                metadata: { payoutAmount, rate: TOKEN_CASHOUT_RATE, tokens: tokensToPayOut }
            });

            await EventsLedger.create({
                actorId: req.user._id,
                actorType: 'admin',
                eventType: 'token_payout',
                resourceType: 'user',
                resourceId: creator._id,
                amount: payoutAmount,
                description: `Payout ${tokensToPayOut} tokens ($${payoutAmount}) to creator ${creator.name}`,
                metadata: {
                    creatorId: creator._id.toString(),
                    tokens: tokensToPayOut,
                    payoutAmount,
                    rate: TOKEN_CASHOUT_RATE
                }
            });

            payouts.push({
                creatorId: creator._id,
                creatorName: creator.name,
                tokens: tokensToPayOut,
                payoutAmount
            });
        }

        res.json({
            message: `Processed ${payouts.length} creator payout(s)`,
            payouts
        });
    } catch (error) {
        console.error('Error processing payouts:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

module.exports = router;
