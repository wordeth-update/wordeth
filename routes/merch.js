const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const MerchOrder = require('../models/MerchOrder');
const { reconcilePendingFulfillmentsForOrder } = require('../services/apliiqFulfillment');
const { getStripeClient } = require('../services/stripeClient');
const press = require('../services/press');
const MerchDesign = require('../models/MerchDesign');
const User = require('../models/User');
const optionalAuth = require('../middleware/optionalAuth');
const fileStorage = require('../services/fileStorage');

const VIEWS_BY_PRODUCT = {
    tshirt: ['front','back','left','right'],
    hoodie: ['front','back','left','right'],
    longsleeve: ['front','back','left','right'],
    sweatshirt: ['front','back','left','right'],
    hat: ['front','back','left','right'],
    tank: ['front','back']
};

const PRINT_AREAS = {
    tshirt:     { front: { x: 30, y: 18, w: 40, h: 45 }, back: { x: 30, y: 18, w: 40, h: 45 }, left: { x: 15, y: 20, w: 25, h: 35 }, right: { x: 60, y: 20, w: 25, h: 35 } },
    hoodie:     { front: { x: 28, y: 22, w: 44, h: 42 }, back: { x: 28, y: 18, w: 44, h: 45 }, left: { x: 12, y: 22, w: 28, h: 35 }, right: { x: 60, y: 22, w: 28, h: 35 } },
    tank:       { front: { x: 25, y: 15, w: 50, h: 50 }, back: { x: 25, y: 15, w: 50, h: 50 } },
    longsleeve: { front: { x: 30, y: 18, w: 40, h: 45 }, back: { x: 30, y: 18, w: 40, h: 45 }, left: { x: 10, y: 20, w: 22, h: 40 }, right: { x: 68, y: 20, w: 22, h: 40 } },
    sweatshirt: { front: { x: 28, y: 20, w: 44, h: 44 }, back: { x: 28, y: 18, w: 44, h: 46 }, left: { x: 12, y: 22, w: 28, h: 35 }, right: { x: 60, y: 22, w: 28, h: 35 } },
    hat:        { front: { x: 20, y: 25, w: 60, h: 40 }, back: { x: 20, y: 25, w: 60, h: 40 }, left: { x: 10, y: 25, w: 35, h: 40 }, right: { x: 55, y: 25, w: 35, h: 40 } }
};

const PRODUCT_CATALOG = {
    tshirt:     { name: 'T-Shirt',     price: 29.99 },
    hoodie:     { name: 'Hoodie',      price: 54.99 },
    tank:       { name: 'Tank Top',    price: 24.99 },
    longsleeve: { name: 'Long Sleeve', price: 34.99 },
    sweatshirt: { name: 'Sweatshirt',  price: 44.99 },
    hat:        { name: 'Cap',         price: 24.99 }
};

const VALID_COLORS = ['black','white','navy','gray','forest','burgundy','sand','slate'];
const VALID_SIZES = ['XS','S','M','L','XL','2XL','3XL'];
const MAX_DESIGN_BYTES = 500000;
const SHIPPING_OPTIONS = [
    { code: 'standard', label: 'Standard shipping', amount: 599, minDays: 3, maxDays: 7 },
    { code: 'upgraded', label: 'Upgraded shipping', amount: 1299, minDays: 2, maxDays: 4 },
    { code: 'rush', label: 'Rush shipping', amount: 2499, minDays: 1, maxDays: 2 }
];

function checkoutDomain() {
    return process.env.REPLIT_DOMAINS
        ? `https://${process.env.REPLIT_DOMAINS.split(',')[0]}`
        : process.env.CLIENT_URL || 'http://localhost:5000';
}

/**
 * The press. Whether ordering is open, how many people asked to be told,
 * and whether this account is one of them.
 */
async function pressStatus(user) {
    const waiting = await User.countDocuments({ merchNotifyAt: { $ne: null } });
    return { open: press.isOpen(), waiting, mine: !!(user && user.merchNotifyAt) };
}
router.get('/press', optionalAuth, async (req, res) => {
    try { res.json({ success: true, data: await pressStatus(req.user) }); }
    catch (e) { res.status(500).json({ success: false, message: 'Could not read the press.' }); }
});
router.post('/press/notify', auth, async (req, res) => {
    try {
        if (!req.user.merchNotifyAt) { req.user.merchNotifyAt = new Date(); await req.user.save(); }
        res.json({ success: true, data: await pressStatus(req.user) });
    } catch (e) { res.status(500).json({ success: false, message: 'Could not save that. Try again.' }); }
});

const DESIGN_VIEWS = ['frontDesign', 'backDesign', 'leftDesign', 'rightDesign'];
const MAX_VIEW_CHARS = 400000;
const DESIGN_FIELDS = 'product color size quantity templateId artistName previewUrl title notes songTitle lyricsSnippet status submittedAt decidedAt decisionNote createdAt';
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * Save a design, as a draft or straight to the merch team (`submit: true`).
 * The preview goes to storage; the views stay as JSON. Nothing is charged:
 * the team checks the artwork for print accuracy and fabric limits and
 * answers by notification and email.
 */
router.post('/designs', auth, async (req, res) => {
    try {
        const { product, color, size, templateId, artistName, designPreview, submit } = req.body || {};
        if (!PRODUCT_CATALOG[product]) return res.status(400).json({ success: false, message: 'Invalid product type' });
        if (!VALID_COLORS.includes(color)) return res.status(400).json({ success: false, message: 'Invalid color' });
        const views = {};
        for (const v of DESIGN_VIEWS) {
            const val = req.body[v];
            if (val == null || val === '') continue;
            if (typeof val !== 'string' || val.length > MAX_VIEW_CHARS) return res.status(400).json({ success: false, message: 'That design is too large.' });
            views[v] = val;
        }
        if (Object.keys(views).length === 0) return res.status(400).json({ success: false, message: 'Put something on it first.' });
        const quantity = Math.min(50, Math.max(1, parseInt(req.body.quantity, 10) || 1));
        let previewUrl = '';
        const m = typeof designPreview === 'string' && designPreview.length < 3 * 1024 * 1024 ? /^data:(image\/(png|jpeg|webp));base64,(.+)$/.exec(designPreview) : null;
        if (m) {
            const key = `designs/${req.user._id}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${m[2] === 'jpeg' ? 'jpg' : m[2]}`;
            try { previewUrl = (await fileStorage.uploadBytes(key, Buffer.from(m[3], 'base64'), m[1])).url; } catch (e) { previewUrl = ''; }
        }
        const submitted = submit === true || submit === 'true';
        const d = await MerchDesign.create({
            userId: req.user._id, product, color, size: typeof size === 'string' ? size.slice(0, 8) : 'M', quantity,
            templateId: typeof templateId === 'string' ? templateId.slice(0, 64) : null,
            artistName: typeof artistName === 'string' ? artistName.slice(0, 100) : null,
            title: str(req.body.title, 120), notes: str(req.body.notes, 1000),
            songTitle: str(req.body.songTitle, 150), lyricsSnippet: str(req.body.lyricsSnippet, 300),
            status: submitted ? 'submitted' : 'draft', submittedAt: submitted ? new Date() : null,
            ...views, previewUrl,
        });
        const count = await MerchDesign.countDocuments({ userId: req.user._id });
        res.status(201).json({ success: true, data: { id: String(d._id), previewUrl, saved: count, status: d.status } });
    } catch (e) {
        console.error('[Merch] save design:', e.message);
        res.status(500).json({ success: false, message: 'Could not save the design. Try again.' });
    }
});
/** A draft (or a declined design, after changes elsewhere) goes to the merch team. */
router.post('/designs/:id/submit', auth, async (req, res) => {
    try {
        const d = await MerchDesign.findOneAndUpdate(
            { _id: req.params.id, userId: req.user._id, status: { $in: ['draft', 'declined'] } },
            { $set: { status: 'submitted', submittedAt: new Date(), decidedAt: null, decisionNote: '', notes: str(req.body?.notes, 1000) || undefined } },
            { new: true }
        ).select(DESIGN_FIELDS).lean();
        if (!d) return res.status(404).json({ success: false, message: 'No design of yours is waiting to be submitted with that id.' });
        res.json({ success: true, data: { ...d, _id: String(d._id) } });
    } catch (e) { res.status(500).json({ success: false, message: 'Could not submit the design. Try again.' }); }
});
/** One of mine, with the artwork, to open in the designer again. */
router.get('/designs/:id', auth, async (req, res) => {
    try {
        const d = await MerchDesign.findOne({ _id: req.params.id, userId: req.user._id }).select(DESIGN_FIELDS + ' frontDesign backDesign leftDesign rightDesign').lean();
        if (!d) return res.status(404).json({ success: false, message: 'No design of yours with that id.' });
        res.json({ success: true, data: { ...d, _id: String(d._id) } });
    } catch (e) { res.status(500).json({ success: false, message: 'Could not load the design.' }); }
});
router.get('/designs', auth, async (req, res) => {
    try {
        const list = await MerchDesign.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(100)
            .select(DESIGN_FIELDS).lean();
        res.json({ success: true, data: list.map((d) => ({ ...d, _id: String(d._id) })) });
    } catch (e) { res.status(500).json({ success: false, message: 'Could not load your designs.' }); }
});

// ── Merch team: submissions ────────────────────────────────────────────
// The w-admin page signs in with the advertiser token, so these use that
// guard, like payouts and reports.
const { authenticateAdvertiser, requireAdmin } = require('./ads');
const Notification = require('../models/Notification');
const mailer = require('../services/mailer');

router.get('/admin/submissions', authenticateAdvertiser, requireAdmin, async (req, res) => {
    try {
        const status = ['submitted', 'approved', 'declined'].includes(req.query.status) ? req.query.status : 'submitted';
        const list = await MerchDesign.find({ status }).sort(status === 'submitted' ? { submittedAt: 1 } : { decidedAt: -1 }).limit(200)
            .select(DESIGN_FIELDS + ' userId decidedBy').populate('userId', 'name email accountType').lean();
        res.json({
            submissions: list.map((d) => ({
                id: String(d._id), product: d.product, productName: (PRODUCT_CATALOG[d.product] || {}).name || d.product,
                color: d.color, size: d.size, quantity: d.quantity, title: d.title, notes: d.notes,
                songTitle: d.songTitle, lyricsSnippet: d.lyricsSnippet, artistName: d.artistName, templateId: d.templateId,
                previewUrl: d.previewUrl, status: d.status, submittedAt: d.submittedAt, decidedAt: d.decidedAt,
                decidedBy: d.decidedBy, decisionNote: d.decisionNote,
                user: d.userId ? { id: String(d.userId._id), name: d.userId.name, email: d.userId.email, accountType: d.userId.accountType } : null,
            }))
        });
    } catch (error) {
        console.error('[Merch] admin submissions:', error);
        res.status(500).json({ message: 'Server error' });
    }
});

/** The full artwork of one submission, for a closer look than the preview. */
router.get('/admin/submissions/:id', authenticateAdvertiser, requireAdmin, async (req, res) => {
    try {
        const d = await MerchDesign.findById(req.params.id).lean();
        if (!d) return res.status(404).json({ message: 'No design with that id.' });
        res.json({ submission: { ...d, id: String(d._id), userId: String(d.userId) } });
    } catch (error) {
        res.status(500).json({ message: 'Server error' });
    }
});

/** Approve or decline, once; the designer hears by push, in the app, and by email. */
async function decideSubmission(req, res, decision) {
    try {
        const note = str(req.body?.note, 500);
        if (decision === 'declined' && !note) return res.status(400).json({ message: 'Tell the designer why; they will see the note.' });
        const d = await MerchDesign.findOneAndUpdate(
            { _id: req.params.id, status: 'submitted' },
            { $set: { status: decision, decidedAt: new Date(), decidedBy: String(req.advertiserId || 'admin'), decisionNote: note } },
            { new: true }
        );
        if (!d) return res.status(404).json({ message: 'No submitted design with that id.' });
        const what = d.title || `${(PRODUCT_CATALOG[d.product] || {}).name || d.product} design`;
        const approved = decision === 'approved';
        const text = approved
            ? `"${what}" is approved.${note ? ' ' + note : ''}`
            : `"${what}" needs a change: ${note}`;
        try {
            await Notification.create({ userId: d.userId, type: approved ? 'merch_approved' : 'merch_declined', fromUserId: d.userId, fromUserName: 'Wordeth', text, refId: String(d._id) });
        } catch (e) { console.error('[Merch] decision notification:', e.message); }
        if (mailer.configured()) {
            const who = await User.findById(d.userId).select('name email').lean();
            if (who && who.email) {
                Promise.resolve(mailer.send({
                    to: who.email,
                    subject: approved ? `Your design is approved: ${what}` : `Your design needs a change: ${what}`,
                    text: `Hi ${who.name || ''},\n\n${text}\n\n${approved ? 'It is in line for the press. You will hear from us again when it moves.' : 'Open it in the app, make the change, and submit it again.'}\n\n— The Wordeth merch team`,
                })).catch(() => {});
            }
        }
        res.json({ message: approved ? 'Approved. The designer has been told.' : 'Declined. The designer has your note.' });
    } catch (error) {
        console.error('[Merch] decide submission:', error);
        res.status(500).json({ message: 'Server error' });
    }
}
router.post('/admin/submissions/:id/approve', authenticateAdvertiser, requireAdmin, (req, res) => decideSubmission(req, res, 'approved'));
router.post('/admin/submissions/:id/decline', authenticateAdvertiser, requireAdmin, (req, res) => decideSubmission(req, res, 'declined'));


router.post('/orders', auth, async (req, res) => {
    try {
        if (!press.isOpen()) {
            return res.status(403).json({ success: false, code: 'PRESS_CLOSED', message: 'Printing has not opened yet. Save the design and we will tell you the day it does.' });
        }
        const { product, color, size, quantity, artistName, artistId, frontDesign, backDesign, leftDesign, rightDesign, designPreview, templateId } = req.body;

        const catalogItem = PRODUCT_CATALOG[product];
        if (!catalogItem) {
            return res.status(400).json({ success: false, message: 'Invalid product type' });
        }

        if (!VALID_COLORS.includes(color)) {
            return res.status(400).json({ success: false, message: 'Invalid color' });
        }

        if (!VALID_SIZES.includes(size)) {
            return res.status(400).json({ success: false, message: 'Invalid size' });
        }

        var qty = parseInt(quantity, 10);
        if (isNaN(qty) || qty < 1 || qty > 50) {
            return res.status(400).json({ success: false, message: 'Quantity must be between 1 and 50' });
        }

        var unitPrice = catalogItem.price;
        var totalPrice = +(unitPrice * qty).toFixed(2);

        var frontStr = typeof frontDesign === 'string' ? frontDesign.substring(0, MAX_DESIGN_BYTES) : null;
        var backStr = typeof backDesign === 'string' ? backDesign.substring(0, MAX_DESIGN_BYTES) : null;
        var leftStr = typeof leftDesign === 'string' ? leftDesign.substring(0, MAX_DESIGN_BYTES) : null;
        var rightStr = typeof rightDesign === 'string' ? rightDesign.substring(0, MAX_DESIGN_BYTES) : null;
        var previewStr = typeof designPreview === 'string' ? designPreview.substring(0, MAX_DESIGN_BYTES) : null;

        var allowedViews = VIEWS_BY_PRODUCT[product] || ['front','back'];
        if (leftStr && !allowedViews.includes('left')) leftStr = null;
        if (rightStr && !allowedViews.includes('right')) rightStr = null;

        const order = await MerchOrder.create({
            userId: req.user.id,
            product,
            productName: catalogItem.name,
            color,
            colorName: color.charAt(0).toUpperCase() + color.slice(1),
            size,
            quantity: qty,
            unitPrice,
            totalPrice,
            artistName: artistName ? String(artistName).substring(0, 200) : null,
            artistId: artistId ? String(artistId).substring(0, 100) : null,
            frontDesign: frontStr,
            backDesign: backStr,
            leftDesign: leftStr,
            rightDesign: rightStr,
            designPreview: previewStr,
            templateId: templateId ? String(templateId).substring(0, 100) : null,
            status: 'pending',
            payment: { status: 'unpaid' },
            apliiq: { submissionStatus: 'not_ready' }
        });

        const stripe = getStripeClient();
        const domain = checkoutDomain();
        const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            customer_email: req.user.email,
            line_items: [{
                price_data: {
                    currency: 'usd',
                    product_data: {
                        name: `${catalogItem.name} — ${order.colorName} / ${size}`,
                        description: 'Custom Wordeth merchandise'
                    },
                    unit_amount: Math.round(unitPrice * 100)
                },
                quantity: qty
            }],
            shipping_address_collection: {
                allowed_countries: ['US', 'CA', 'GB', 'AU', 'NZ']
            },
            phone_number_collection: { enabled: true },
            shipping_options: SHIPPING_OPTIONS.map(option => ({
                shipping_rate_data: {
                    type: 'fixed_amount',
                    fixed_amount: { amount: option.amount, currency: 'usd' },
                    display_name: option.label,
                    metadata: { wordethShippingCode: option.code },
                    delivery_estimate: {
                        minimum: { unit: 'business_day', value: option.minDays },
                        maximum: { unit: 'business_day', value: option.maxDays }
                    }
                }
            })),
            metadata: {
                type: 'merch_order',
                merchOrderId: order._id.toString(),
                userId: req.user.id.toString()
            },
            payment_intent_data: {
                metadata: {
                    type: 'merch_order',
                    merchOrderId: order._id.toString(),
                    userId: req.user.id.toString()
                }
            },
            success_url: `${domain}/merch.html?payment=success&order=${order._id}`,
            cancel_url: `${domain}/merch.html?payment=canceled&order=${order._id}`
        });
        order.payment.stripeCheckoutSessionId = session.id;
        await order.save();

        await reconcilePendingFulfillmentsForOrder(order).catch(error => {
            console.error('[Apliiq] Pending fulfillment reconciliation failed:', error.message);
        });

        res.json({
            success: true,
            data: { orderId: order._id, status: order.status, checkoutUrl: session.url, sessionId: session.id },
            message: 'Checkout created'
        });
    } catch (error) {
        console.error('Error creating merch order:', error);
        res.status(500).json({ success: false, message: 'Failed to place order' });
    }
});

router.get('/orders', auth, async (req, res) => {
    try {
        const orders = await MerchOrder.find({ userId: req.user.id }).sort({ createdAt: -1 }).limit(50).select('-frontDesign -backDesign -leftDesign -rightDesign -designPreview');
        res.json({ success: true, data: orders });
    } catch (error) {
        console.error('Error fetching order history:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch order history' });
    }
});

router.get('/orders/:orderId', auth, async (req, res) => {
    try {
        const order = await MerchOrder.findOne({ _id: req.params.orderId, userId: req.user.id }).select('-designPreview');
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        res.json({ success: true, data: order });
    } catch (error) {
        console.error('Error fetching order:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch order' });
    }
});

router.get('/orders/:orderId/fulfillment', auth, async (req, res) => {
    try {
        if (req.user.role !== 'ADMIN') {
            return res.status(403).json({ success: false, message: 'Admin access required' });
        }

        const order = await MerchOrder.findById(req.params.orderId).populate('userId', 'username email');
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        var allowedViews = VIEWS_BY_PRODUCT[order.product] || ['front','back'];
        var printAreas = PRINT_AREAS[order.product] || {};

        var designViews = [];
        if (order.frontDesign) {
            try {
                var fd = JSON.parse(order.frontDesign);
                designViews.push({
                    view: 'front',
                    printArea: printAreas.front || null,
                    objectCount: fd.objects ? fd.objects.length : 0,
                    fabricJson: fd
                });
            } catch(e) { /* skip malformed */ }
        }
        if (order.backDesign) {
            try {
                var bd = JSON.parse(order.backDesign);
                designViews.push({
                    view: 'back',
                    printArea: printAreas.back || null,
                    objectCount: bd.objects ? bd.objects.length : 0,
                    fabricJson: bd
                });
            } catch(e) { /* skip malformed */ }
        }
        if (order.leftDesign && allowedViews.includes('left')) {
            try {
                var ld = JSON.parse(order.leftDesign);
                designViews.push({
                    view: 'left',
                    printArea: printAreas.left || null,
                    objectCount: ld.objects ? ld.objects.length : 0,
                    fabricJson: ld
                });
            } catch(e) { /* skip malformed */ }
        }
        if (order.rightDesign && allowedViews.includes('right')) {
            try {
                var rd = JSON.parse(order.rightDesign);
                designViews.push({
                    view: 'right',
                    printArea: printAreas.right || null,
                    objectCount: rd.objects ? rd.objects.length : 0,
                    fabricJson: rd
                });
            } catch(e) { /* skip malformed */ }
        }

        var specSheet = {
            orderId: order._id,
            orderDate: order.createdAt,
            status: order.status,
            customer: order.userId ? { username: order.userId.username, email: order.userId.email } : null,
            product: {
                type: order.product,
                name: order.productName,
                color: order.color,
                colorName: order.colorName,
                size: order.size,
                quantity: order.quantity
            },
            pricing: {
                unitPrice: order.unitPrice,
                totalPrice: order.totalPrice
            },
            templateId: order.templateId || null,
            artistName: order.artistName || null,
            availableViews: allowedViews,
            designViews: designViews,
            printSpecs: {
                resolution: '300 DPI',
                format: 'Fabric.js JSON (render to PNG at print resolution)',
                colorMode: 'CMYK conversion required for DTG',
                notes: 'Each designView contains Fabric.js canvas JSON. Render at target print dimensions using node-canvas or headless browser. printArea values are percentages relative to garment dimensions.'
            }
        };

        res.json({ success: true, data: specSheet });
    } catch (error) {
        console.error('Error generating fulfillment spec:', error);
        res.status(500).json({ success: false, message: 'Failed to generate fulfillment spec' });
    }
});

router.get('/fulfillment/queue', auth, async (req, res) => {
    try {
        if (req.user.role !== 'ADMIN') {
            return res.status(403).json({ success: false, message: 'Admin access required' });
        }

        var statusFilter = req.query.status || 'pending';
        var validStatuses = ['pending', 'confirmed', 'production', 'shipped', 'delivered', 'cancelled', 'refunded'];
        if (!validStatuses.includes(statusFilter)) {
            return res.status(400).json({ success: false, message: 'Invalid status filter' });
        }

        var page = Math.max(1, parseInt(req.query.page) || 1);
        var limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        var skip = (page - 1) * limit;

        var [orders, total] = await Promise.all([
            MerchOrder.find({ status: statusFilter })
                .populate('userId', 'username email')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .select('-frontDesign -backDesign -leftDesign -rightDesign -designPreview'),
            MerchOrder.countDocuments({ status: statusFilter })
        ]);

        var queue = orders.map(function(o) {
            var views = VIEWS_BY_PRODUCT[o.product] || ['front','back'];
            return {
                orderId: o._id,
                orderDate: o.createdAt,
                status: o.status,
                customer: o.userId ? { username: o.userId.username, email: o.userId.email } : null,
                product: o.productName,
                productType: o.product,
                color: o.colorName,
                size: o.size,
                quantity: o.quantity,
                totalPrice: o.totalPrice,
                templateId: o.templateId || null,
                paymentStatus: o.payment?.status || 'unpaid',
                apliqSubmission: {
                    status: o.apliiq?.submissionStatus || 'not_ready',
                    attempts: o.apliiq?.attempts || 0,
                    orderId: o.apliiq?.orderId || '',
                    lastError: o.apliiq?.lastError || ''
                },
                availableViews: views,
                fulfillmentUrl: '/api/merch/orders/' + o._id + '/fulfillment'
            };
        });

        res.json({
            success: true,
            data: queue,
            pagination: { page: page, limit: limit, total: total, pages: Math.ceil(total / limit) }
        });
    } catch (error) {
        console.error('Error fetching fulfillment queue:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch fulfillment queue' });
    }
});

router.patch('/orders/:orderId/status', auth, async (req, res) => {
    try {
        if (req.user.role !== 'ADMIN') {
            return res.status(403).json({ success: false, message: 'Admin access required' });
        }

        var { status, trackingNumber, notes } = req.body;
        var validStatuses = ['pending', 'confirmed', 'production', 'shipped', 'delivered', 'cancelled', 'refunded'];
        if (!status || !validStatuses.includes(status)) {
            return res.status(400).json({ success: false, message: 'Invalid status' });
        }

        var update = { status: status };
        if (trackingNumber) update.trackingNumber = String(trackingNumber).substring(0, 200);
        if (notes) update.notes = String(notes).substring(0, 1000);

        if (status === 'cancelled' || status === 'refunded') {
            update['payment.status'] = status === 'refunded' ? 'refunded' : 'cancelled';
            update['payment.closedAt'] = new Date();
            update['apliiq.submissionStatus'] = 'cancelled';
            update['apliiq.nextAttemptAt'] = null;
        }

        var order = await MerchOrder.findByIdAndUpdate(req.params.orderId, { $set: update }, { new: true })
            .select('-frontDesign -backDesign -leftDesign -rightDesign -designPreview');

        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        res.json({ success: true, data: order, message: 'Order status updated' });
    } catch (error) {
        console.error('Error updating order status:', error);
        res.status(500).json({ success: false, message: 'Failed to update order status' });
    }
});

module.exports = router;
