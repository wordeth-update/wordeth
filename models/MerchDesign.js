const mongoose = require('mongoose');

/**
 * A design someone made in the app.
 *
 * It starts as a draft. Submitting it puts it in front of the merch team,
 * who check the artwork for print accuracy and fabric limits and approve
 * or decline it, with a note the designer sees. The views are the same
 * Fabric JSON an order carries, so an approved design becomes an order
 * with nothing redrawn. The preview is a file in storage, keyed by the
 * account so it goes when the account does.
 */
const STATUSES = ['draft', 'submitted', 'approved', 'declined'];
const merchDesignSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    product: { type: String, required: true },
    color: { type: String, required: true },
    size: { type: String, default: 'M' },
    templateId: { type: String, default: null },
    artistName: { type: String, default: null },
    frontDesign: { type: String, default: '' },
    backDesign: { type: String, default: '' },
    leftDesign: { type: String, default: '' },
    rightDesign: { type: String, default: '' },
    previewUrl: { type: String, default: '' },
    // What the designer calls it, and what they want the merch team to know.
    title: { type: String, default: '', maxlength: 120 },
    notes: { type: String, default: '', maxlength: 1000 },
    songTitle: { type: String, default: '', maxlength: 150 },
    lyricsSnippet: { type: String, default: '', maxlength: 300 },
    quantity: { type: Number, default: 1, min: 1, max: 50 },
    // Review by the merch team.
    status: { type: String, enum: STATUSES, default: 'draft', index: true },
    submittedAt: { type: Date, default: null },
    decidedAt: { type: Date, default: null },
    decidedBy: { type: String, default: null },
    decisionNote: { type: String, default: '', maxlength: 500 },
}, { timestamps: true });

merchDesignSchema.index({ userId: 1, createdAt: -1 });
merchDesignSchema.index({ status: 1, submittedAt: 1 });

module.exports = mongoose.model('MerchDesign', merchDesignSchema);
module.exports.STATUSES = STATUSES;
