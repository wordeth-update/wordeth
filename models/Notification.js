const mongoose = require('mongoose');

const notificationSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    type: {
        type: String,
        enum: ['new_follower', 'follower_created_room', 'follower_joined_room', 'collab_invite', 'collab_response', 'room_nudge_5min', 'room_nudge_start', 'room_live', 'room_invite', 'wildcard_peek_available', 'merch_approved', 'merch_declined'],
        required: true
    },
    fromUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    fromUserName: {
        type: String,
        default: ''
    },
    fromUserAvatar: {
        type: String,
        default: ''
    },
    roomId: {
        type: String,
        default: null
    },
    roomName: {
        type: String,
        default: null
    },
    // A line of its own, for notifications that are not about a person or a room (a design decision, say).
    text: {
        type: String,
        default: ''
    },
    // What it is about, when that is not a room: a design id, for instance.
    refId: {
        type: String,
        default: null
    },
    read: {
        type: Boolean,
        default: false,
        index: true
    }
}, {
    timestamps: true
});

notificationSchema.index({ userId: 1, createdAt: -1 });
notificationSchema.index({ userId: 1, read: 1 });

// Every stored notification is also pushed to the recipient's phones. The
// hook runs after the write, so a push failure can never lose the record.
notificationSchema.post('save', function (doc) {
    const { pushNotification } = require('../services/push');
    pushNotification(doc).catch(err => console.error('[Push] send error:', err.message));
});

module.exports = mongoose.model('Notification', notificationSchema);
