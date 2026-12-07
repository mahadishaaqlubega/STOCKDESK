const { Sale, Purchase, Setting, CreditPayment, SupplierPayment } = require('../models');

// Old debts: money a customer already owed the shop, or the shop already
// owed a supplier, before the shop started using StockDesk. Stored as a sale
// (or purchase) with no items, flagged isOpeningBalance, so balances,
// payments, statements and reminders treat it like any other debt while
// sales, profit, stock and money-received reports leave it out.

const MAX_AMOUNT = 9999999999.99; // NUMERIC(12, 2)

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function dateString(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseAmount(value) {
  const amount = roundMoney(Number(value));
  if (value === null || value === undefined || value === '' || !Number.isFinite(amount) || amount <= 0) {
    throw httpError(400, 'Enter how much is owed (more than 0)');
  }
  if (amount > MAX_AMOUNT) throw httpError(400, 'That amount is too large');
  return amount;
}

// "Owed since" (YYYY-MM-DD, optional). Returns { day, at }: the calendar day
// and the moment to store. Today or no date means now. A day ahead of the
// server is allowed because the shop's clock can be ahead of UTC.
function parseSince(value, now = new Date()) {
  if (value === null || value === undefined || value === '') return { day: dateString(now), at: now };
  const text = String(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const parsed = match && new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
  if (!parsed || parsed.getUTCDate() !== Number(match[3]) || parsed.getUTCMonth() !== Number(match[2]) - 1) {
    throw httpError(400, 'Owed since must be a date (YYYY-MM-DD)');
  }
  if (Number(match[1]) < 2000) throw httpError(400, 'Owed since must be after the year 2000');
  const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
  if (text > dateString(tomorrow)) throw httpError(400, 'Owed since cannot be in the future');
  // Midday UTC is the same calendar day everywhere the app is used.
  return text >= dateString(now) ? { day: text, at: now } : { day: text, at: parsed };
}

function parseDueDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
    throw httpError(400, 'Due date must be a date (YYYY-MM-DD)');
  }
  return text;
}

function cleanNotes(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().slice(0, 500);
  return text || null;
}

// Body fields { amount, since?, dueDate?, notes? } checked in one place.
function parseOpeningBalance(body = {}) {
  return {
    amount: parseAmount(body.amount),
    since: parseSince(body.since),
    dueDate: parseDueDate(body.dueDate),
    notes: cleanNotes(body.notes),
  };
}

// Pass currency when creating many at once to skip the settings lookup.
async function createCustomerOpeningBalance({ shopId, customerId, userId, amount, since, dueDate = null, notes = null, currency, transaction }) {
  const settings = currency ? { currency } : await Setting.findOne({ where: { shopId }, attributes: ['currency'], transaction });
  return Sale.create(
    {
      isOpeningBalance: true,
      date: since.at,
      createdAt: since.at,
      total: 0,
      creditAmount: amount,
      balanceDue: amount,
      dueDate,
      notes,
      paymentMethod: 'Credit',
      paymentSplits: null,
      currency: settings?.currency || 'USD',
      cashierId: userId,
      customerId,
      shopId,
    },
    { transaction }
  );
}

async function createSupplierOpeningBalance({ shopId, supplierId, userId, amount, since, dueDate = null, notes = null, transaction }) {
  return Purchase.create(
    {
      isOpeningBalance: true,
      supplierId,
      purchaseDate: since.day,
      total: amount,
      amountPaid: 0,
      balanceDue: amount,
      dueDate,
      notes,
      paymentMethod: null,
      createdByUserId: userId,
      shopId,
    },
    { transaction }
  );
}

// An old debt entered by mistake can be removed until a payment is made on it.
async function removeCustomerOpeningBalance({ shopId, customerId, saleId, transaction }) {
  if (!Number.isInteger(saleId) || saleId <= 0) throw httpError(404, 'Old debt not found');
  const sale = await Sale.findOne({
    where: { id: saleId, shopId, customerId, isOpeningBalance: true },
    transaction,
    lock: transaction?.LOCK?.UPDATE,
  });
  if (!sale) throw httpError(404, 'Old debt not found');
  const payments = await CreditPayment.count({ where: { saleId: sale.id, shopId }, transaction });
  if (payments > 0) throw httpError(400, 'A payment was already received on this old debt, so it cannot be removed');
  await sale.destroy({ transaction });
  return sale;
}

async function removeSupplierOpeningBalance({ shopId, supplierId, purchaseId, transaction }) {
  if (!Number.isInteger(purchaseId) || purchaseId <= 0) throw httpError(404, 'Old debt not found');
  const purchase = await Purchase.findOne({
    where: { id: purchaseId, shopId, supplierId, isOpeningBalance: true },
    transaction,
    lock: transaction?.LOCK?.UPDATE,
  });
  if (!purchase) throw httpError(404, 'Old debt not found');
  const payments = await SupplierPayment.count({ where: { purchaseId: purchase.id, shopId }, transaction });
  if (payments > 0) throw httpError(400, 'A payment was already made on this old debt, so it cannot be removed');
  await purchase.destroy({ transaction });
  return purchase;
}

module.exports = {
  parseOpeningBalance,
  parseAmount,
  parseSince,
  createCustomerOpeningBalance,
  createSupplierOpeningBalance,
  removeCustomerOpeningBalance,
  removeSupplierOpeningBalance,
};
