require('./setup');

// Supplier models are not in the shared mock list; add them before the app
// (and its controllers) load.
const models = require('../src/models');
const mockModel = () => ({
  findOne: jest.fn(),
  findAll: jest.fn().mockResolvedValue([]),
  count: jest.fn().mockResolvedValue(0),
  create: jest.fn(),
  update: jest.fn(),
  destroy: jest.fn(),
});
for (const name of ['Supplier', 'Purchase', 'PurchaseItem']) models[name] = models[name] || mockModel();

const request = require('supertest');
const app = require('../src/app');
const { adminToken, staffToken, mockAuthUsers } = require('./helpers');
const { parseSince, parseOpeningBalance } = require('../src/utils/openingBalance');

const { Sale, Customer, CreditPayment, Setting, Supplier, Purchase, SupplierPayment, SaleReturn, sequelize } = models;

beforeAll(() => mockAuthUsers());
beforeEach(() => {
  jest.clearAllMocks();
  Setting.findOne.mockResolvedValue({ currency: 'UGX' });
});

const auth = (token) => ({ Authorization: `Bearer ${token}` });

describe('parseSince / parseOpeningBalance', () => {
  const now = new Date('2026-12-07T09:00:00Z');

  it('uses now when no date or today is given', () => {
    expect(parseSince('', now).at).toBe(now);
    expect(parseSince('2026-12-07', now).at).toBe(now);
  });

  it('dates an older debt at midday UTC of that day', () => {
    const since = parseSince('2026-03-15', now);
    expect(since.day).toBe('2026-03-15');
    expect(since.at.toISOString()).toBe('2026-03-15T12:00:00.000Z');
  });

  it('rejects future, impossible and malformed dates', () => {
    expect(() => parseSince('2026-12-20', now)).toThrow(/future/);
    expect(() => parseSince('2026-02-30', now)).toThrow(/date/);
    expect(() => parseSince('15/03/2026', now)).toThrow(/date/);
    expect(() => parseSince('1999-01-01', now)).toThrow(/2000/);
  });

  it('needs an amount above 0', () => {
    expect(() => parseOpeningBalance({ amount: 0 })).toThrow(/more than 0/);
    expect(() => parseOpeningBalance({ amount: 'abc' })).toThrow(/more than 0/);
    expect(() => parseOpeningBalance({})).toThrow(/more than 0/);
    expect(parseOpeningBalance({ amount: '150000.456', notes: '  old book  ' })).toMatchObject({ amount: 150000.46, notes: 'old book', dueDate: null });
  });
});

describe('POST /api/customers/:id/opening-balance', () => {
  it('is for the owner only', async () => {
    const res = await request(app).post('/api/customers/5/opening-balance').set(auth(staffToken())).send({ amount: 1000 });
    expect(res.status).toBe(403);
    expect(Sale.create).not.toHaveBeenCalled();
  });

  it('rejects a missing amount', async () => {
    const res = await request(app).post('/api/customers/5/opening-balance').set(auth(adminToken())).send({ amount: 0 });
    expect(res.status).toBe(400);
    expect(Sale.create).not.toHaveBeenCalled();
  });

  it('404s for a customer of another shop', async () => {
    Customer.findOne.mockResolvedValueOnce(null);
    const res = await request(app).post('/api/customers/5/opening-balance').set(auth(adminToken())).send({ amount: 1000 });
    expect(res.status).toBe(404);
    expect(Customer.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { id: '5', shopId: 10 } }));
  });

  it('records a debt that is not a sale: total 0, owed amount, dated when it started', async () => {
    Customer.findOne.mockResolvedValueOnce({ id: 5, name: 'Grace' });
    Sale.create.mockResolvedValueOnce({ id: 77 });
    const res = await request(app)
      .post('/api/customers/5/opening-balance')
      .set(auth(adminToken()))
      .send({ amount: 150000, since: '2026-03-15', notes: 'old book page 12' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: 77, amount: 150000, since: '2026-03-15' });
    const [row] = Sale.create.mock.calls[0];
    expect(row).toMatchObject({
      isOpeningBalance: true,
      total: 0,
      creditAmount: 150000,
      balanceDue: 150000,
      paymentMethod: 'Credit',
      currency: 'UGX',
      customerId: 5,
      shopId: 10,
      cashierId: 1,
      notes: 'old book page 12',
    });
    expect(row.createdAt.toISOString()).toBe('2026-03-15T12:00:00.000Z');
  });
});

describe('DELETE /api/customers/:id/opening-balance/:saleId', () => {
  it('refuses once a payment was received on it', async () => {
    Customer.findOne.mockResolvedValueOnce({ id: 5, name: 'Grace' });
    Sale.findOne.mockResolvedValueOnce({ id: 77, creditAmount: '1000.00', destroy: jest.fn() });
    CreditPayment.count.mockResolvedValueOnce(1);
    const res = await request(app).delete('/api/customers/5/opening-balance/77').set(auth(adminToken()));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/payment/);
  });

  it('only finds old debts, never real sales', async () => {
    Customer.findOne.mockResolvedValueOnce({ id: 5, name: 'Grace' });
    Sale.findOne.mockResolvedValueOnce(null);
    const res = await request(app).delete('/api/customers/5/opening-balance/77').set(auth(adminToken()));
    expect(res.status).toBe(404);
    expect(Sale.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 77, shopId: 10, customerId: 5, isOpeningBalance: true } }));
  });

  it('removes an unpaid one', async () => {
    const destroy = jest.fn();
    Customer.findOne.mockResolvedValueOnce({ id: 5, name: 'Grace' });
    Sale.findOne.mockResolvedValueOnce({ id: 77, creditAmount: '1000.00', destroy });
    CreditPayment.count.mockResolvedValueOnce(0);
    const res = await request(app).delete('/api/customers/5/opening-balance/77').set(auth(adminToken()));
    expect(res.status).toBe(204);
    expect(destroy).toHaveBeenCalled();
  });
});

describe('POST /api/customers with an old debt', () => {
  it('staff cannot add one', async () => {
    const res = await request(app).post('/api/customers').set(auth(staffToken())).send({ name: 'Grace', openingBalance: { amount: 5000 } });
    expect(res.status).toBe(403);
    expect(Customer.create).not.toHaveBeenCalled();
  });

  it('saves the customer and the debt in one transaction', async () => {
    Customer.create.mockResolvedValueOnce({ id: 9, name: 'Grace' });
    Sale.create.mockResolvedValueOnce({ id: 78 });
    const res = await request(app).post('/api/customers').set(auth(adminToken())).send({ name: 'Grace', openingBalance: { amount: 5000 } });
    expect(res.status).toBe(201);
    expect(sequelize.transaction).toHaveBeenCalled();
    expect(Sale.create.mock.calls[0][0]).toMatchObject({ isOpeningBalance: true, customerId: 9, balanceDue: 5000 });
  });

  it('a plain customer needs no transaction', async () => {
    Customer.create.mockResolvedValueOnce({ id: 9, name: 'Grace' });
    const res = await request(app).post('/api/customers').set(auth(staffToken())).send({ name: 'Grace', openingBalance: { amount: '' } });
    expect(res.status).toBe(201);
    expect(Sale.create).not.toHaveBeenCalled();
  });
});

describe('sales reports leave old debts out', () => {
  it('money received and sold on credit', async () => {
    Sale.sum = jest.fn().mockResolvedValue(0);
    SaleReturn.sum = jest.fn().mockResolvedValue(0);
    const res = await request(app).get('/api/reports/payments?start=2026-11-01').set(auth(adminToken()));
    expect(res.status).toBe(200);
    for (const [query] of Sale.findAll.mock.calls) expect(query.where.isOpeningBalance).toBe(false);
    expect(Sale.sum.mock.calls[0][1].where.isOpeningBalance).toBe(false);
  });

  it('the sales list', async () => {
    const res = await request(app).get('/api/sales').set(auth(adminToken()));
    expect(res.status).toBe(200);
    expect(Sale.findAll.mock.calls[0][0].where).toMatchObject({ shopId: 10, isOpeningBalance: false });
  });

  it('sales, profit and orders for a period (dashboard and range report)', async () => {
    const db = require('../src/config/db');
    const spy = jest.spyOn(db, 'query').mockResolvedValue([{}]);
    const { getMetricsForRange } = require('../src/utils/businessMetrics');
    await getMetricsForRange(10, new Date('2026-11-01T00:00:00'), new Date('2026-11-30T23:59:59'));
    const sql = String(spy.mock.calls[0][0]);
    expect(sql).toMatch(/FROM "sales" s\s+WHERE[^)]*"isOpeningBalance" = false/);
    spy.mockRestore();
  });
});

describe('customer import with an Old debt column', () => {
  it('adds the old debt for a new customer', async () => {
    Customer.findAll.mockResolvedValueOnce([]);
    Sale.findAll.mockResolvedValueOnce([]);
    Customer.bulkCreate.mockResolvedValueOnce([{ id: 31 }, { id: 32 }]);
    Sale.create.mockResolvedValue({ id: 90 });
    const res = await request(app)
      .post('/api/import/customers')
      .set(auth(adminToken()))
      .send({ dryRun: false, rows: [{ name: 'Grace', openingBalance: '150,000' }, { name: 'John', openingBalance: '' }] });

    expect(res.status).toBe(201);
    expect(Sale.create).toHaveBeenCalledTimes(1);
    expect(Sale.create.mock.calls[0][0]).toMatchObject({ isOpeningBalance: true, customerId: 31, balanceDue: 150000 });
  });

  it('does not add it twice when the same file is imported again', async () => {
    Customer.findAll.mockResolvedValueOnce([{ id: 31, name: 'Grace', phone: null, whatsapp: null, email: null, address: null, notes: null }]);
    Sale.findAll.mockResolvedValueOnce([{ customerId: 31 }]);
    const res = await request(app)
      .post('/api/import/customers')
      .set(auth(adminToken()))
      .send({ dryRun: true, rows: [{ name: 'Grace', openingBalance: 150000 }] });

    expect(res.status).toBe(200);
    expect(res.body.rows[0]).toMatchObject({ action: 'unchanged', changes: ['old debt already recorded, not added again'] });
  });

  it('rejects a negative old debt', async () => {
    Customer.findAll.mockResolvedValueOnce([]);
    Sale.findAll.mockResolvedValueOnce([]);
    const res = await request(app).post('/api/import/customers').set(auth(adminToken())).send({ dryRun: true, rows: [{ name: 'Grace', openingBalance: '-500' }] });
    expect(res.body.rows[0]).toMatchObject({ action: 'error', message: expect.stringMatching(/Old debt/) });
  });
});

describe('suppliers', () => {
  it('records what the shop already owed, without stock', async () => {
    Supplier.findOne.mockResolvedValueOnce({ id: 4, name: 'Mukwano' });
    Purchase.create.mockResolvedValueOnce({ id: 55 });
    const res = await request(app).post('/api/suppliers/4/opening-balance').set(auth(adminToken())).send({ amount: 800000, since: '2026-10-01' });
    expect(res.status).toBe(201);
    expect(Purchase.create.mock.calls[0][0]).toMatchObject({
      isOpeningBalance: true,
      supplierId: 4,
      purchaseDate: '2026-10-01',
      total: 800000,
      amountPaid: 0,
      balanceDue: 800000,
      shopId: 10,
    });
  });

  it('refuses to remove one already paid on', async () => {
    Supplier.findOne.mockResolvedValueOnce({ id: 4, name: 'Mukwano' });
    Purchase.findOne.mockResolvedValueOnce({ id: 55, total: '800000.00', destroy: jest.fn() });
    SupplierPayment.count.mockResolvedValueOnce(2);
    const res = await request(app).delete('/api/suppliers/4/opening-balance/55').set(auth(adminToken()));
    expect(res.status).toBe(400);
  });

  it('is for the owner only', async () => {
    const res = await request(app).post('/api/suppliers/4/opening-balance').set(auth(staffToken())).send({ amount: 1000 });
    expect(res.status).toBe(403);
  });
});
