require('./setup');

const express = require('express');
const request = require('supertest');

/**
 * A design goes to the merch team and comes back approved or declined,
 * and the designer is told: a stored Notification (which pushes itself)
 * and an email. The database is mocked; what matters is what gets
 * written and who gets told.
 */
let mockUser;
let mockRole = 'admin';
const mockCreate = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockNotify = jest.fn();
const mockMail = jest.fn().mockResolvedValue({ sent: true });

jest.mock('../middleware/auth', () => (req, res, next) => { req.user = mockUser; next(); });
jest.mock('../routes/ads', () => ({
    authenticateAdvertiser: (req, res, next) => { req.advertiserId = 'adv1'; req.advertiserRole = mockRole; next(); },
    requireAdmin: (req, res, next) => (req.advertiserRole === 'admin' ? next() : res.status(403).json({ message: 'Admin access required' })),
}));
jest.mock('../models/MerchDesign', () => ({
    create: (...a) => mockCreate(...a),
    countDocuments: jest.fn().mockResolvedValue(1),
    findOneAndUpdate: (...a) => mockFindOneAndUpdate(...a),
    find: jest.fn(),
    findById: jest.fn(),
}));
jest.mock('../models/MerchOrder', () => ({}));
jest.mock('../models/User', () => ({
    countDocuments: jest.fn().mockResolvedValue(0),
    findById: () => ({ select: () => ({ lean: () => Promise.resolve({ name: 'Dee', email: 'dee@example.com' }) }) }),
}));
jest.mock('../models/Notification', () => ({ create: (...a) => mockNotify(...a) }));
jest.mock('../services/mailer', () => ({ configured: () => true, send: (...a) => mockMail(...a) }));
jest.mock('../services/fileStorage', () => ({ uploadBytes: jest.fn().mockResolvedValue({ url: 'https://files/x.png' }) }));
jest.mock('../services/apliiqFulfillment', () => ({ reconcilePendingFulfillmentsForOrder: jest.fn() }));
jest.mock('../services/stripeClient', () => ({ getStripeClient: () => ({}) }));
jest.mock('../services/press', () => ({ isOpen: () => false }));
jest.mock('../middleware/optionalAuth', () => (req, res, next) => next());

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api/merch', require('../routes/merch'));

const FRONT = JSON.stringify({ objects: [{ type: 'text', text: 'hi' }] });

beforeEach(() => {
    jest.clearAllMocks();
    mockRole = 'admin';
    mockUser = { _id: 'u1', name: 'Dee', email: 'dee@example.com' };
    mockCreate.mockImplementation(async (doc) => ({ _id: 'd1', ...doc }));
});

describe('submitting a design', () => {
    test('submit: true sends it to the merch team with the designer\'s notes', async () => {
        const res = await request(app).post('/api/merch/designs')
            .send({ product: 'tshirt', color: 'black', size: 'L', quantity: 3, frontDesign: FRONT, submit: true, title: 'Rain tee', notes: 'Keep the text white', lyricsSnippet: 'rain on me' })
            .expect(201);
        expect(res.body.data.status).toBe('submitted');
        const doc = mockCreate.mock.calls[0][0];
        expect(doc.status).toBe('submitted');
        expect(doc.submittedAt).toBeInstanceOf(Date);
        expect(doc.quantity).toBe(3);
        expect(doc.title).toBe('Rain tee');
        expect(doc.notes).toBe('Keep the text white');
    });

    test('without submit it stays a draft', async () => {
        const res = await request(app).post('/api/merch/designs').send({ product: 'hoodie', color: 'black', frontDesign: FRONT }).expect(201);
        expect(res.body.data.status).toBe('draft');
        expect(mockCreate.mock.calls[0][0].submittedAt).toBeNull();
    });

    test('a blank design is refused', async () => {
        await request(app).post('/api/merch/designs').send({ product: 'tshirt', color: 'black', submit: true }).expect(400);
        expect(mockCreate).not.toHaveBeenCalled();
    });
});

describe('the merch team decides', () => {
    const design = { _id: 'd1', userId: 'u1', product: 'tshirt', title: 'Rain tee' };

    test('approving tells the designer in the app and by email', async () => {
        mockFindOneAndUpdate.mockResolvedValue(design);
        const res = await request(app).post('/api/merch/admin/submissions/d1/approve').send({ note: 'Looks great' }).expect(200);
        expect(res.body.message).toMatch(/Approved/);
        expect(mockFindOneAndUpdate.mock.calls[0][0]).toEqual({ _id: 'd1', status: 'submitted' });
        expect(mockFindOneAndUpdate.mock.calls[0][1].$set.status).toBe('approved');
        expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', type: 'merch_approved', refId: 'd1', text: expect.stringContaining('Rain tee') }));
        expect(mockMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'dee@example.com', subject: expect.stringContaining('approved') }));
    });

    test('declining needs a note, and the note reaches the designer', async () => {
        await request(app).post('/api/merch/admin/submissions/d1/decline').send({ note: '' }).expect(400);
        expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
        mockFindOneAndUpdate.mockResolvedValue(design);
        await request(app).post('/api/merch/admin/submissions/d1/decline').send({ note: 'The logo is too small to print' }).expect(200);
        expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ type: 'merch_declined', text: expect.stringContaining('too small to print') }));
        expect(mockMail).toHaveBeenCalledWith(expect.objectContaining({ subject: expect.stringContaining('needs a change') }));
    });

    test('a design that is not waiting cannot be decided twice', async () => {
        mockFindOneAndUpdate.mockResolvedValue(null);
        await request(app).post('/api/merch/admin/submissions/d1/approve').send({}).expect(404);
        expect(mockNotify).not.toHaveBeenCalled();
    });

    test('only admins may decide', async () => {
        mockRole = 'advertiser';
        await request(app).post('/api/merch/admin/submissions/d1/approve').send({}).expect(403);
    });
});
