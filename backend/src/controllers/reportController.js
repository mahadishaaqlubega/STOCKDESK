const { Sale, SaleItem, Product, User, Expense, Customer } = require('../models');

const RANGE_SALES_LIMIT = 1000;
const { fn, col, Op, literal } = require('sequelize');
const { parseLocalDate, localDateString } = require('../config/timezone');
const { paymentBreakdown } = require('../utils/paymentBreakdown');
const { startOfDay, endOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth, getMetricsForRange } = require('../utils/businessMetrics');
const sequelize = require('../config/db');

// Products expiring within this many days are flagged on the dashboard.
const EXPIRY_WARNING_DAYS = 30;

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

function buildComparison(currentValue, previousValue) {
  const delta = currentValue - previousValue;
  const percentChange = previousValue === 0 ? (currentValue === 0 ? 0 : 100) : (delta / previousValue) * 100;

  return {
    current: currentValue,
    previous: previousValue,
    delta,
    percentChange,
  };
}

exports.summary = async (req, res, next) => {
  try {
    const now = new Date();
    const todayStart = startOfDay(now);
    const todayEnd = endOfDay(now);

    const yesterdayDate = new Date(todayStart);
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterdayStart = startOfDay(yesterdayDate);
    const yesterdayEnd = endOfDay(yesterdayDate);

    const thisWeekStart = startOfWeek(now);
    const thisWeekEnd = endOfWeek(now);
    const lastWeekDate = new Date(thisWeekStart);
    lastWeekDate.setDate(lastWeekDate.getDate() - 7);
    const lastWeekStart = startOfWeek(lastWeekDate);
    const lastWeekEnd = endOfWeek(lastWeekDate);

    const thisMonthStart = startOfMonth(now);
    const thisMonthEnd = endOfMonth(now);
    const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonthStart = startOfMonth(lastMonthDate);
    const lastMonthEnd = endOfMonth(lastMonthDate);

    const empty = { netSales: 0, grossSales: 0, grossProfit: 0, itemsSold: 0, orderCount: 0, discountTotal: 0 };
    const safe = async (fn) => { try { return await fn(); } catch { return empty; } };

    const [today, yesterday, thisWeek, lastWeek, thisMonth, lastMonth] = await Promise.all([
      safe(() => getMetricsForRange(req.user.shopId, todayStart, todayEnd)),
      safe(() => getMetricsForRange(req.user.shopId, yesterdayStart, yesterdayEnd)),
      safe(() => getMetricsForRange(req.user.shopId, thisWeekStart, thisWeekEnd)),
      safe(() => getMetricsForRange(req.user.shopId, lastWeekStart, lastWeekEnd)),
      safe(() => getMetricsForRange(req.user.shopId, thisMonthStart, thisMonthEnd)),
      safe(() => getMetricsForRange(req.user.shopId, lastMonthStart, lastMonthEnd)),
    ]);

    res.json({
      periods: {
        today,
        yesterday,
        thisWeek,
        lastWeek,
        thisMonth,
        lastMonth,
      },
      comparisons: {
        todayVsYesterday: {
          netSales: buildComparison(today.netSales, yesterday.netSales),
          grossProfit: buildComparison(today.grossProfit, yesterday.grossProfit),
          itemsSold: buildComparison(today.itemsSold, yesterday.itemsSold),
        },
        thisWeekVsLastWeek: {
          netSales: buildComparison(thisWeek.netSales, lastWeek.netSales),
          grossProfit: buildComparison(thisWeek.grossProfit, lastWeek.grossProfit),
          itemsSold: buildComparison(thisWeek.itemsSold, lastWeek.itemsSold),
        },
        thisMonthVsLastMonth: {
          netSales: buildComparison(thisMonth.netSales, lastMonth.netSales),
          grossProfit: buildComparison(thisMonth.grossProfit, lastMonth.grossProfit),
          itemsSold: buildComparison(thisMonth.itemsSold, lastMonth.itemsSold),
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.dashboardStats = async (req, res, next) => {
  try {
    const shopId = req.user.shopId;
    const now = new Date();
    const sevenDaysAgo = new Date(now);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);
    sevenDaysAgo.setHours(0, 0, 0, 0);

    const emptyProducts = { totalProducts: 0, totalStock: 0, lowStockCount: 0, outOfStockCount: 0, expiredCount: 0, expiringSoonCount: 0 };
    const safe = async (fn) => { try { return await fn(); } catch { return null; } };

    const [productStats, salesTrend] = await Promise.all([
      safe(() => sequelize.query(
        `SELECT
           COUNT(*)::int AS "totalProducts",
           COALESCE(SUM("quantity"), 0)::int AS "totalStock",
           -- Respect each product's own reorder level; out-of-stock is reported separately.
           COUNT(*) FILTER (WHERE "quantity" > 0 AND "quantity" <= COALESCE("lowStock", 5))::int AS "lowStockCount",
           COUNT(*) FILTER (WHERE "quantity" <= 0)::int AS "outOfStockCount",
           -- Optional expiry dates: only stock still on the shelf matters.
           COUNT(*) FILTER (WHERE "quantity" > 0 AND "expiryDate" < :today)::int AS "expiredCount",
           COUNT(*) FILTER (WHERE "quantity" > 0 AND "expiryDate" >= :today AND "expiryDate" <= :soon)::int AS "expiringSoonCount"
         FROM "products"
         WHERE "shopId" = :shopId AND COALESCE("type", 'goods') = 'goods' AND "isActive" = true`,
        { replacements: { shopId, today: localDateString(now), soon: localDateString(addDays(now, EXPIRY_WARNING_DAYS)) }, type: sequelize.QueryTypes.SELECT }
      )),
      safe(() => sequelize.query(
        `SELECT
           to_char(s."createdAt", 'YYYY-MM-DD') AS "day",
           COALESCE(SUM(s."total"), 0) AS "sales",
           COUNT(s.id)::int AS "orders"
         FROM "sales" s
         WHERE s."shopId" = :shopId AND s."createdAt" >= :start AND s."isOpeningBalance" = false
         GROUP BY to_char(s."createdAt", 'YYYY-MM-DD')
         ORDER BY day`,
        { replacements: { shopId, start: sevenDaysAgo }, type: sequelize.QueryTypes.SELECT }
      )),
    ]);

    res.json({
      products: (productStats && productStats[0]) || emptyProducts,
      salesTrend: salesTrend || [],
    });
  } catch (error) {
    next(error);
  }
};

exports.dailySales = async (req, res, next) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const sales = await Sale.findAll({
      where: { shopId: req.user.shopId, isOpeningBalance: false, createdAt: { [Op.gte]: today } },
      order: [['createdAt', 'DESC']],
    });
    res.json(sales);
  } catch (error) {
    next(error);
  }
};

exports.monthlySales = async (req, res, next) => {
  try {
    const start = new Date();
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    const sales = await Sale.findAll({
      where: { shopId: req.user.shopId, isOpeningBalance: false, createdAt: { [Op.gte]: start } },
      order: [['createdAt', 'DESC']],
    });
    res.json(sales);
  } catch (error) {
    next(error);
  }
};

// Top 10 products of all time, net of returns. `?by=profit` ranks by profit
// instead of units; profit is cost-sensitive, so it is for admins only.
// A line's profit uses the cost recorded at sale time (older lines fall back
// to the current buy price). Whole-sale discounts aren't split per item, so
// profit here is before those.
exports.bestSelling = async (req, res, next) => {
  const isAdmin = req.user.role === 'Admin';
  const byProfit = req.query.by === 'profit';
  if (byProfit && !isAdmin) return res.status(403).json({ message: 'Access denied' });
  try {
    const rows = await sequelize.query(
      `WITH sold AS (
         SELECT si."productId",
                SUM(si."quantity") AS "units",
                SUM(si."price" * si."quantity") AS "revenue",
                SUM((si."price" - COALESCE(NULLIF(si."costOfGoods", 0), p."buyPrice", 0)) * si."quantity") AS "profit"
         FROM "sale_items" si
         LEFT JOIN "products" p ON p.id = si."productId"
         WHERE si."shopId" = :shopId
         GROUP BY si."productId"
       ),
       returned AS (
         SELECT ri."productId",
                SUM(ri."quantity") AS "units",
                SUM(ri."refundAmount") AS "revenue",
                SUM(ri."refundAmount" - ri."quantity" * COALESCE(NULLIF(lc."costOfGoods", 0), p."buyPrice", 0)) AS "profit"
         FROM "sale_return_items" ri
         JOIN "sale_returns" r ON r.id = ri."returnId"
         LEFT JOIN "products" p ON p.id = ri."productId"
         LEFT JOIN LATERAL (
           SELECT si."costOfGoods" FROM "sale_items" si
           WHERE si."saleId" = r."saleId" AND si."productId" = ri."productId"
           LIMIT 1
         ) lc ON true
         WHERE r."shopId" = :shopId
         GROUP BY ri."productId"
       ),
       net AS (
         SELECT s."productId", p."name",
                s."units" - COALESCE(rt."units", 0) AS "unitsold",
                s."revenue" - COALESCE(rt."revenue", 0) AS "revenue",
                s."profit" - COALESCE(rt."profit", 0) AS "profit"
         FROM sold s
         JOIN "products" p ON p.id = s."productId" AND p."shopId" = :shopId
         LEFT JOIN returned rt ON rt."productId" = s."productId"
       )
       SELECT * FROM net
       WHERE ${byProfit ? '"profit" > 0' : '"unitsold" > 0'}
       ORDER BY ${byProfit ? '"profit"' : '"unitsold"'} DESC, "name" ASC
       LIMIT 10`,
      { replacements: { shopId: req.user.shopId }, type: sequelize.QueryTypes.SELECT }
    );
    // Same shape as before ({ productId, unitsold, Product: { id, name } })
    // so existing screens keep working.
    res.json(rows.map((row) => ({
      productId: row.productId,
      unitsold: Number(row.unitsold) || 0,
      ...(isAdmin ? { revenue: Number(row.revenue) || 0, profit: Number(row.profit) || 0 } : {}),
      Product: { id: row.productId, name: row.name },
    })));
  } catch (error) {
    // Return empty list instead of crashing - dashboard degrades gracefully
    console.error('bestSelling query failed:', error.message);
    res.json([]);
  }
};

exports.salesByCashier = async (req, res, next) => {
  try {
    const report = await Sale.findAll({
      where: { shopId: req.user.shopId, isOpeningBalance: false },
      attributes: ['cashierId', [fn('SUM', col('Sale.total')), 'revenue'], [fn('COUNT', col('Sale.id')), 'salesCount']],
      include: [{ model: User, as: 'cashier', attributes: ['name'], where: { shopId: req.user.shopId } }],
      group: ['Sale.cashierId', 'cashier.id'],
    });
    res.json(report);
  } catch (error) {
    next(error);
  }
};

exports.rangeReport = async (req, res, next) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ message: 'start and end query params required' });

    const rangeStart = startOfDay(parseLocalDate(start));
    const rangeEnd = endOfDay(parseLocalDate(end));

    const [metrics, sales, topProducts, tierRows, payments] = await Promise.all([
      getMetricsForRange(req.user.shopId, rangeStart, rangeEnd),
      // Sale headers only (no line items) and capped: a month of a busy shop
      // was 31 MB and a minute of database time when every item was included.
      // Totals come from `metrics`, which always covers the whole range.
      Sale.findAll({
        where: { shopId: req.user.shopId, isOpeningBalance: false, createdAt: { [Op.gte]: rangeStart, [Op.lte]: rangeEnd } },
        attributes: ['id', 'createdAt', 'total', 'taxAmount', 'discount', 'paymentMethod', 'balanceDue', 'priceTier'],
        include: [
          { model: User, as: 'cashier', attributes: ['id', 'name'] },
          { model: Customer, as: 'customer', attributes: ['id', 'name'] },
        ],
        order: [['createdAt', 'DESC']],
        limit: RANGE_SALES_LIMIT,
      }),
      SaleItem.findAll({
        where: { shopId: req.user.shopId },
        attributes: ['productId', [fn('SUM', col('SaleItem.quantity')), 'unitsSold'], [fn('SUM', literal('"SaleItem"."price" * "SaleItem"."quantity"')), 'revenue']],
        include: [
          { model: Sale, attributes: [], where: { shopId: req.user.shopId, createdAt: { [Op.gte]: rangeStart, [Op.lte]: rangeEnd } }, required: true },
          { model: Product, attributes: ['id', 'name', 'buyPrice'], required: false },
        ],
        group: ['SaleItem.productId', 'Product.id'],
        order: [[fn('SUM', col('SaleItem.quantity')), 'DESC']],
        limit: 10,
      }),
      // Retail vs wholesale takings for the whole range.
      Sale.findAll({
        where: { shopId: req.user.shopId, isOpeningBalance: false, createdAt: { [Op.gte]: rangeStart, [Op.lte]: rangeEnd } },
        attributes: ['priceTier', [fn('COUNT', col('id')), 'orders'], [fn('SUM', col('total')), 'total']],
        group: ['priceTier'],
        raw: true,
      }),
      paymentBreakdown(req.user.shopId, rangeStart, rangeEnd),
    ]);
    const byPriceTier = { retail: { orders: 0, total: 0 }, wholesale: { orders: 0, total: 0 } };
    for (const row of tierRows) {
      const key = row.priceTier === 'wholesale' ? 'wholesale' : 'retail';
      byPriceTier[key] = { orders: Number(row.orders) || 0, total: Number(row.total) || 0 };
    }

    const expensesInRange = await Expense.findAll({
      where: { shopId: req.user.shopId, date: { [Op.gte]: start, [Op.lte]: end } },
    });
    const totalExpenses = expensesInRange.reduce((sum, e) => sum + parseFloat(e.amount || 0), 0);

    res.json({ metrics, sales, salesTruncated: sales.length === RANGE_SALES_LIMIT, topProducts, totalExpenses, byPriceTier, payments, start, end });
  } catch (error) {
    next(error);
  }
};

// Money received on one day (or from start to end) by Cash, Mobile Money
// and Card, including payments on debts.
exports.paymentsByMethod = async (req, res, next) => {
  try {
    const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    const { start } = req.query;
    const end = req.query.end || start;
    if (!isDay(start) || !isDay(end)) return res.status(400).json({ message: 'start (and optional end) must be dates like 2026-11-01' });
    if (end < start) return res.status(400).json({ message: 'end cannot be before start' });

    const breakdown = await paymentBreakdown(req.user.shopId, startOfDay(parseLocalDate(start)), endOfDay(parseLocalDate(end)));
    res.json({ start, end, ...breakdown });
  } catch (error) {
    next(error);
  }
};

const SLOW_STOCK_LIMIT = 200;

// Stock on the shelf that hasn't sold in `days` days (default 60): active
// goods with quantity > 0 whose last sale, or the day they were added if
// never sold, is before the cutoff. Most money tied up first, valued at buy
// price. Totals cover every such item; the list is capped.
exports.slowStock = async (req, res, next) => {
  try {
    const days = req.query.days === undefined ? 60 : Number(req.query.days);
    if (!Number.isInteger(days) || days < 7 || days > 365) return res.status(400).json({ message: 'days must be a whole number from 7 to 365' });
    const cutoff = addDays(new Date(), -days);

    const rows = await sequelize.query(
      `WITH last_sold AS (
         SELECT si."productId", MAX(s."createdAt") AS "lastSold"
         FROM "sale_items" si
         JOIN "sales" s ON s.id = si."saleId"
         WHERE s."shopId" = :shopId
         GROUP BY si."productId"
       )
       SELECT p.id, p.name, p.category, p.quantity,
              p."buyPrice", p."sellPrice", p."createdAt", ls."lastSold"
       FROM "products" p
       LEFT JOIN last_sold ls ON ls."productId" = p.id
       WHERE p."shopId" = :shopId AND p."isActive" = true AND p."type" = 'goods'
         AND p.quantity > 0
         AND COALESCE(ls."lastSold", p."createdAt") < :cutoff
       ORDER BY p.quantity * p."buyPrice" DESC, p.name ASC`,
      { replacements: { shopId: req.user.shopId, cutoff }, type: sequelize.QueryTypes.SELECT }
    );

    const items = rows.map((row) => {
      const quantity = Number(row.quantity) || 0;
      return {
        id: row.id,
        name: row.name,
        category: row.category,
        quantity,
        stockValue: quantity * (Number(row.buyPrice) || 0),
        sellValue: quantity * (Number(row.sellPrice) || 0),
        lastSold: row.lastSold || null,
        addedAt: row.createdAt,
      };
    });
    res.json({
      days,
      count: items.length,
      units: items.reduce((sum, i) => sum + i.quantity, 0),
      stockValue: items.reduce((sum, i) => sum + i.stockValue, 0),
      sellValue: items.reduce((sum, i) => sum + i.sellValue, 0),
      items: items.slice(0, SLOW_STOCK_LIMIT),
      truncated: items.length > SLOW_STOCK_LIMIT,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/reports/stock-runway?days=30 - how many days each product's stock
// will last at the speed it sold over the last `days` days (14 to 90),
// soonest first, with how many to order so it lasts 30 days.
exports.stockRunway = async (req, res, next) => {
  try {
    const days = req.query.days === undefined ? 30 : Number(req.query.days);
    if (!Number.isInteger(days) || days < 7 || days > 90) return res.status(400).json({ message: 'days must be a whole number from 7 to 90' });
    const now = new Date();
    const since = addDays(now, -days);

    const rows = await sequelize.query(
      `WITH sold AS (
         SELECT si."productId", SUM(si."quantity") AS "units"
         FROM "sale_items" si
         JOIN "sales" s ON s.id = si."saleId"
         WHERE s."shopId" = :shopId AND s."createdAt" >= :since
         GROUP BY si."productId"
       ),
       returned AS (
         SELECT ri."productId", SUM(ri."quantity") AS "units"
         FROM "sale_return_items" ri
         JOIN "sale_returns" r ON r.id = ri."returnId"
         WHERE r."shopId" = :shopId AND r."createdAt" >= :since
         GROUP BY ri."productId"
       )
       SELECT p.id, p.name, p.category, p.quantity, p."buyPrice", p."sellPrice", p."createdAt",
              s."units" AS "sold", COALESCE(rt."units", 0) AS "returned"
       FROM "products" p
       JOIN sold s ON s."productId" = p.id
       LEFT JOIN returned rt ON rt."productId" = p.id
       WHERE p."shopId" = :shopId AND p."isActive" = true AND COALESCE(p."type", 'goods') = 'goods'`,
      { replacements: { shopId: req.user.shopId, since }, type: sequelize.QueryTypes.SELECT }
    );

    const { buildRunway, summarise, COVER_DAYS } = require('../utils/stockRunway');
    const items = buildRunway(rows, { days, now });
    res.json({
      days,
      coverDays: COVER_DAYS,
      ...summarise(items),
      count: items.length,
      items: items.slice(0, SLOW_STOCK_LIMIT),
      truncated: items.length > SLOW_STOCK_LIMIT,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/reports/below-cost?days=30 - sale lines in the last `days` days
// (7 to 365) where the price paid, after any discount on the sale and less
// returns, was below what the item cost, with the money lost and why.
exports.belowCost = async (req, res, next) => {
  try {
    const days = req.query.days === undefined ? 30 : Number(req.query.days);
    if (!Number.isInteger(days) || days < 7 || days > 365) return res.status(400).json({ message: 'days must be a whole number from 7 to 365' });
    const since = addDays(new Date(), -days);

    const rows = await sequelize.query(
      `WITH recent AS (
         SELECT s.id, s."createdAt", s.discount, s."priceTier", s."cashierId", s."customerId"
         FROM "sales" s
         WHERE s."shopId" = :shopId AND s."createdAt" >= :since AND s."isOpeningBalance" = false
       ),
       subtotals AS (
         SELECT si."saleId", SUM(si.price * si.quantity) AS "subtotal"
         FROM "sale_items" si JOIN recent r ON r.id = si."saleId"
         GROUP BY si."saleId"
       ),
       returned AS (
         SELECT sr."saleId", ri."productId", SUM(ri.quantity) AS "units"
         FROM "sale_return_items" ri
         JOIN "sale_returns" sr ON sr.id = ri."returnId"
         JOIN recent r ON r.id = sr."saleId"
         GROUP BY sr."saleId", ri."productId"
       )
       SELECT r.id AS "saleId", rc."receiptNumber", r."createdAt", r."priceTier",
              si."productId", p.name AS "productName", p.category,
              si.quantity, COALESCE(rt.units, 0) AS "returned",
              si.price, si."listPrice",
              COALESCE(NULLIF(si."costOfGoods", 0), p."buyPrice", 0) AS "cost",
              st.subtotal AS "saleSubtotal", COALESCE(r.discount, 0) AS "saleDiscount",
              u.name AS "cashierName", c.name AS "customerName"
       FROM recent r
       JOIN "sale_items" si ON si."saleId" = r.id
       JOIN subtotals st ON st."saleId" = r.id
       LEFT JOIN "products" p ON p.id = si."productId"
       LEFT JOIN returned rt ON rt."saleId" = r.id AND rt."productId" = si."productId"
       LEFT JOIN "receipts" rc ON rc."saleId" = r.id
       LEFT JOIN "users" u ON u.id = r."cashierId"
       LEFT JOIN "customers" c ON c.id = r."customerId"
       WHERE COALESCE(p."type", 'goods') = 'goods'`,
      { replacements: { shopId: req.user.shopId, since }, type: sequelize.QueryTypes.SELECT }
    );

    const { findBelowCost, summariseBelowCost } = require('../utils/belowCost');
    const lines = findBelowCost(rows);
    res.json({
      days,
      ...summariseBelowCost(lines),
      items: lines.slice(0, SLOW_STOCK_LIMIT),
      truncated: lines.length > SLOW_STOCK_LIMIT,
    });
  } catch (error) {
    next(error);
  }
};

exports.customerSales = async (req, res, next) => {
  try {
    const sales = await Sale.findAll({
      where: { shopId: req.user.shopId, customerId: req.params.customerId, isOpeningBalance: false },
      include: [
        { model: SaleItem, as: 'items', required: false, include: [{ model: Product, attributes: ['id', 'name'] }] },
        { model: User, as: 'cashier', attributes: ['id', 'name'] },
      ],
      order: [['createdAt', 'DESC']],
      limit: 50,
    });
    res.json(sales);
  } catch (error) {
    next(error);
  }
};
