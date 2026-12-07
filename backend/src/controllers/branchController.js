const { Op } = require('sequelize');
const { Shop, User, Organization, Expense, Setting, Product, sequelize } = require('../models');
const { listBranches, canAddBranch, createBranch } = require('../utils/branches');
const { getShopStatus } = require('../utils/subscription');
const { getMetricsForRange, startOfDay, endOfDay } = require('../utils/businessMetrics');
const { parseLocalDate, localDateString } = require('../config/timezone');
const auditController = require('./auditController');
const { sessionBody } = require('./authController');
const { cashSummary, findOpenSession } = require('./tillController');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 366;
const TREND_DAYS = 7;
const money = (value) => Math.round((Number(value) || 0) * 100) / 100;

// GET /api/branches - the business this owner runs and its branches. Anyone
// who is not a business owner gets an empty list, so the app simply shows no
// branch switcher.
exports.list = async (req, res, next) => {
  try {
    const organizationId = req.user.ownerOrgId;
    const mayAdd = await canAddBranch(req.user);
    if (!organizationId) return res.json({ organization: null, currentShopId: req.user.shopId, branches: [], canAddBranch: mayAdd });

    const [organization, shops] = await Promise.all([
      Organization.findByPk(organizationId, { attributes: ['id', 'name'] }),
      listBranches(organizationId),
    ]);
    res.json({
      organization: organization ? { id: organization.id, name: organization.name } : null,
      currentShopId: req.user.shopId,
      canAddBranch: mayAdd,
      branches: shops.map((shop) => ({
        id: shop.id,
        name: shop.name,
        location: shop.location || null,
        isActive: shop.isActive !== false,
        current: shop.id === req.user.shopId,
      })),
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/branches { name, location?, phone?, businessName?, copyProducts?, copySettings? }
// The owner opens a new branch from the shop they are in. It starts on its
// own free trial; the owner stays in this branch and can switch to the new
// one straight away.
exports.create = async (req, res, next) => {
  try {
    if (!(await canAddBranch(req.user))) {
      return res.status(403).json({ message: 'Only the business owner can open a new branch.' });
    }
    const body = req.body || {};
    const result = await sequelize.transaction((transaction) => createBranch({
      ownerId: req.user.id,
      name: body.name,
      location: body.location,
      phone: body.phone,
      businessName: body.businessName,
      copyProducts: body.copyProducts !== false,
      copySettings: body.copySettings !== false,
      transaction,
    }));
    const details = { branch: result.shop.name, from: result.from.name, productsCopied: result.productsCopied };
    await Promise.all([
      auditController.logAction(req.user.id, result.from.id, 'ADD_BRANCH', 'SHOP', result.shop.id, details, req),
      auditController.logAction(result.owner.id, result.shop.id, 'ADD_BRANCH', 'SHOP', result.shop.id, details, req),
    ]);
    res.status(201).json({
      organization: { id: result.organization.id, name: result.organization.name },
      branch: { id: result.shop.id, name: result.shop.name, location: result.shop.location || null, trialEndsAt: result.shop.trialEndsAt },
      productsCopied: result.productsCopied,
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};

// GET /api/branches/stock?q=sugar - where a product is in stock across the
// owner's branches: one row per product, a quantity per branch.
exports.stock = async (req, res, next) => {
  try {
    const organizationId = req.user.ownerOrgId;
    if (!organizationId) return res.status(403).json({ message: 'Only the business owner can see stock across branches.' });
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q.length < 2) return res.status(400).json({ message: 'Type at least 2 letters to search.' });

    const shops = await listBranches(organizationId);
    // The branch the owner is in comes first, the rest by name.
    const ordered = [...shops].sort((a, b) => (b.id === req.user.shopId) - (a.id === req.user.shopId));
    const { escapeLike } = require('../utils/sql');
    const { groupAcrossBranches } = require('../utils/branchStock');
    const like = { [Op.iLike]: `%${escapeLike(q)}%` };
    const products = await Product.findAll({
      where: {
        shopId: { [Op.in]: ordered.map((s) => s.id) },
        isActive: true,
        [Op.and]: [
          { [Op.or]: [{ type: 'goods' }, { type: null }] },
          { [Op.or]: [{ name: like }, { sku: like }] },
        ],
      },
      attributes: ['id', 'shopId', 'name', 'sku', 'category', 'quantity', 'sellPrice', 'lowStock'],
      order: [['name', 'ASC']],
      limit: 1000,
      raw: true,
    });
    const rows = groupAcrossBranches(products, ordered);
    res.json({
      branches: ordered.map((s) => ({ id: s.id, name: s.name, current: s.id === req.user.shopId })),
      products: rows.slice(0, 100),
      more: rows.length > 100,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/branches/switch { shopId } - signs the owner in to their own
// login in another branch of the same business. The browser only names the
// branch; which login to use is decided here, never taken from the request.
exports.switchBranch = async (req, res, next) => {
  try {
    const organizationId = req.user.ownerOrgId;
    if (!organizationId) {
      return res.status(403).json({ message: 'Only the business owner can switch between branches.' });
    }
    const shopId = Number.parseInt(req.body?.shopId, 10);
    if (!Number.isInteger(shopId) || shopId <= 0) return res.status(400).json({ message: 'Choose a branch.' });
    if (shopId === req.user.shopId) return res.status(400).json({ message: 'You are already in this branch.' });

    const shop = await Shop.findOne({ where: { id: shopId, organizationId }, attributes: ['id', 'name', 'slug', 'isActive', 'organizationId'] });
    if (!shop) return res.status(404).json({ message: 'That branch was not found.' });

    const status = await getShopStatus(shop.id).catch(() => null);
    if (shop.isActive === false || status?.disabled) {
      return res.status(403).json({ message: `${shop.name} has been disabled. Please contact StockDesk support.` });
    }

    const target = await User.findOne({ where: { shopId: shop.id, ownerOrgId: organizationId, role: 'Admin' } });
    if (!target) return res.status(404).json({ message: 'Your login for that branch is missing. Please contact StockDesk support.' });

    const from = await Shop.findByPk(req.user.shopId, { attributes: ['id', 'name'] });
    await Promise.all([
      auditController.logAction(req.user.id, req.user.shopId, 'SWITCH_BRANCH', 'SHOP', shop.id, { to: shop.name }, req),
      auditController.logAction(target.id, shop.id, 'SWITCH_BRANCH', 'SHOP', shop.id, { from: from?.name || null }, req),
    ]);

    res.json(await sessionBody(target, shop));
  } catch (error) {
    next(error);
  }
};

// One branch's figures for the owner's overview. Every number comes from the
// same calculation the branch's own screens use (Reports, Dashboard, Till,
// customers who owe), so the owner sees the same totals in both places.
async function branchSnapshot(shop, { rangeStart, rangeEnd, start, end, trendStart }) {
  const shopId = shop.id;
  const safe = (promise, fallback) => Promise.resolve(promise).catch((error) => {
    console.error(`[branches] overview for shop ${shopId}:`, error.message);
    return fallback;
  });
  const select = (sql, replacements) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });

  const [metrics, expenses, stockRows, owedRows, trendRows, till, status, setting] = await Promise.all([
    safe(getMetricsForRange(shopId, rangeStart, rangeEnd), null),
    // Same rule as the Reports page: expenses dated inside the range.
    safe(Expense.sum('amount', { where: { shopId, date: { [Op.gte]: start, [Op.lte]: end } } }), 0),
    safe(select(
      `SELECT
         COUNT(*)::int AS "products",
         COALESCE(SUM(GREATEST("quantity", 0)), 0)::float AS "units",
         COALESCE(SUM(GREATEST("quantity", 0) * COALESCE("buyPrice", 0)), 0)::float AS "costValue",
         COALESCE(SUM(GREATEST("quantity", 0) * COALESCE("sellPrice", 0)), 0)::float AS "retailValue",
         COUNT(*) FILTER (WHERE "quantity" > 0 AND "quantity" <= COALESCE("lowStock", 5))::int AS "lowStock",
         COUNT(*) FILTER (WHERE "quantity" <= 0)::int AS "outOfStock"
       FROM "products"
       WHERE "shopId" = :shopId AND COALESCE("type", 'goods') = 'goods' AND "isActive" = true`,
      { shopId }
    ), []),
    safe(select(
      `SELECT COALESCE(SUM("balanceDue"), 0)::float AS "owed", COUNT(DISTINCT "customerId")::int AS "customers"
       FROM "sales" WHERE "shopId" = :shopId AND "balanceDue" > 0`,
      { shopId }
    ), []),
    // Same daily grouping as the dashboard's 7-day chart.
    safe(select(
      `SELECT to_char(s."createdAt", 'YYYY-MM-DD') AS "day", COALESCE(SUM(s."total"), 0)::float AS "sales"
       FROM "sales" s
       WHERE s."shopId" = :shopId AND s."createdAt" >= :trendStart AND s."isOpeningBalance" = false
       GROUP BY to_char(s."createdAt", 'YYYY-MM-DD')`,
      { shopId, trendStart }
    ), []),
    safe(findOpenSession(shopId).then(async (session) => {
      if (!session) return null;
      const { expectedCash } = await cashSummary(session, new Date());
      return { openedAt: session.openedAt, expectedCash };
    }), null),
    safe(getShopStatus(shopId), null),
    safe(Setting.findOne({ where: { shopId }, attributes: ['currency'] }), null),
  ]);

  const stock = (stockRows && stockRows[0]) || {};
  const owed = (owedRows && owedRows[0]) || {};
  const grossProfit = money(metrics?.grossProfit);
  const totalExpenses = money(expenses);
  const byDay = new Map((trendRows || []).map((row) => [row.day, Number(row.sales) || 0]));
  const trend = [];
  for (let i = 0; i < TREND_DAYS; i += 1) {
    const day = new Date(trendStart);
    day.setDate(day.getDate() + i);
    const key = localDateString(day);
    trend.push({ day: key, sales: money(byDay.get(key)) });
  }

  return {
    id: shopId,
    name: shop.name,
    location: shop.location || null,
    isActive: shop.isActive !== false,
    currency: setting?.currency || null,
    // False when the sales figures could not be worked out for this branch.
    available: Boolean(metrics),
    sales: {
      net: money(metrics?.netSales),
      orders: Number(metrics?.orderCount) || 0,
      items: Number(metrics?.itemsSold) || 0,
      refunds: money(metrics?.refundTotal),
    },
    grossProfit,
    expenses: totalExpenses,
    netProfit: money(grossProfit - totalExpenses),
    stock: {
      products: Number(stock.products) || 0,
      units: Number(stock.units) || 0,
      costValue: money(stock.costValue),
      retailValue: money(stock.retailValue),
      lowStock: Number(stock.lowStock) || 0,
      outOfStock: Number(stock.outOfStock) || 0,
    },
    owed: { amount: money(owed.owed), customers: Number(owed.customers) || 0 },
    till: till ? { open: true, openedAt: till.openedAt, expectedCash: money(till.expectedCash) } : { open: false },
    subscription: status ? { state: status.state, daysLeft: status.daysLeft ?? null, readOnly: Boolean(status.readOnly) } : null,
    trend,
  };
}

const SUM_KEYS = [
  ['sales', 'net'], ['sales', 'orders'], ['sales', 'items'], ['sales', 'refunds'],
  ['grossProfit'], ['expenses'], ['netProfit'],
  ['stock', 'products'], ['stock', 'units'], ['stock', 'costValue'], ['stock', 'retailValue'], ['stock', 'lowStock'], ['stock', 'outOfStock'],
  ['owed', 'amount'], ['owed', 'customers'],
];

// Totals across branches. Customers who owe are counted per branch, so one
// person owing at two branches counts twice.
function addUp(branches) {
  const totals = { sales: {}, stock: {}, owed: {} };
  for (const path of SUM_KEYS) {
    const value = money(branches.reduce((sum, b) => sum + (Number(path.reduce((o, k) => o?.[k], b)) || 0), 0));
    if (path.length === 1) totals[path[0]] = value;
    else totals[path[0]][path[1]] = value;
  }
  const openTills = branches.filter((b) => b.till.open);
  totals.till = { open: openTills.length, expectedCash: money(openTills.reduce((sum, b) => sum + b.till.expectedCash, 0)) };
  totals.trend = (branches[0]?.trend || []).map((point, i) => ({
    day: point.day,
    sales: money(branches.reduce((sum, b) => sum + (b.trend[i]?.sales || 0), 0)),
  }));
  return totals;
}

// GET /api/branches/overview?start=YYYY-MM-DD&end=YYYY-MM-DD - every branch's
// sales, profit, expenses, stock, money owed and till for the owner, plus
// the totals. Read-only, so it works even when a branch's plan has lapsed.
exports.overview = async (req, res, next) => {
  try {
    const organizationId = req.user.ownerOrgId;
    if (!organizationId) {
      // A single shop's owner sees an empty page offering to open a branch.
      if (await canAddBranch(req.user)) return res.json({ organization: null, branches: [], totals: null, canAddBranch: true });
      return res.status(403).json({ message: 'Only the owner of a business with branches can see this page.' });
    }

    const today = localDateString(new Date());
    const start = String(req.query.start || today);
    const end = String(req.query.end || start);
    if (!DATE_RE.test(start) || !DATE_RE.test(end)) return res.status(400).json({ message: 'Dates must look like 2026-12-31.' });
    const rangeStart = startOfDay(parseLocalDate(start));
    const rangeEnd = endOfDay(parseLocalDate(end));
    if (Number.isNaN(rangeStart.getTime()) || Number.isNaN(rangeEnd.getTime())) return res.status(400).json({ message: 'Choose valid dates.' });
    if (rangeEnd < rangeStart) return res.status(400).json({ message: 'The end date is before the start date.' });
    if ((rangeEnd - rangeStart) / 86400000 > MAX_RANGE_DAYS) return res.status(400).json({ message: 'Choose a period of one year or less.' });

    const trendStart = startOfDay(new Date());
    trendStart.setDate(trendStart.getDate() - (TREND_DAYS - 1));

    const [organization, shops] = await Promise.all([
      Organization.findByPk(organizationId, { attributes: ['id', 'name'] }),
      listBranches(organizationId),
    ]);
    const branches = await Promise.all(shops.map((shop) => branchSnapshot(shop, { rangeStart, rangeEnd, start, end, trendStart })));
    const currencies = [...new Set(branches.map((b) => b.currency).filter(Boolean))];

    res.json({
      organization: organization ? { id: organization.id, name: organization.name } : null,
      currentShopId: req.user.shopId,
      period: { start, end },
      currency: currencies[0] || 'UGX',
      mixedCurrency: currencies.length > 1,
      branches: branches.map((b) => ({ ...b, current: b.id === req.user.shopId })),
      totals: addUp(branches),
      canAddBranch: true,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
};
