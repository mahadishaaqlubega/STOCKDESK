import { getToken, logout } from './auth';
import { NetworkError, configureConnectivity, markOffline, markOnline } from './connectivity';

export const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000/api';
configureConnectivity(API_BASE);
const PRINTER_API_BASE = import.meta.env.VITE_PRINTER_API_URL || 'http://localhost:4000/api';
const PRINTER_BRIDGE_KEY = import.meta.env.VITE_PRINTER_BRIDGE_KEY || '';

function normalizeBaseUrl(url) {
  return String(url || '').replace(/\/+$/, '');
}

const USE_EXTERNAL_PRINTER_BRIDGE = normalizeBaseUrl(PRINTER_API_BASE) !== normalizeBaseUrl(API_BASE);

function buildPrinterPayloadFromSale(sale, settings) {
  const items = Array.isArray(sale?.items)
    ? sale.items.map((item) => ({
        name: item?.Product?.name || item?.name || 'Item',
        price: Number(item?.price || item?.Product?.sellPrice || 0),
        quantity: Number(item?.quantity || 0),
      }))
    : [];

  const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);

  return {
    saleData: {
      id: sale.id,
      createdAt: sale.createdAt,
      receiptNumber: sale.receipt?.receiptNumber || `SD-${String(sale.id).padStart(6, '0')}`,
      items,
      subtotal,
      discount: Number(sale.discount || 0),
      discountType: sale.discountType || 'fixed',
      total: Number(sale.total || 0),
      currency: sale.currency || settings?.currency || 'UGX',
      paymentMethod: sale.paymentMethod || 'Cash',
      cashierName: sale.cashier?.name || 'Unknown',
    },
    settings: {
      shopName: settings?.shop?.name || settings?.shopName || 'StockDesk',
      address: settings?.address || '',
      phone: settings?.phone || '',
      vat: Number(settings?.vat || 0),
      receiptFooter: settings?.receiptFooter || '',
    },
  };
}

async function request(path, options = {}) {
  const token = getToken();
  const isAuthPath = path.startsWith('/auth/');

  if (!token && !isAuthPath) {
    logout({ message: 'Session expired. Please log in again.' });
    throw new Error('Session expired. Please log in again.');
  }

  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, { ...options, headers });
  } catch {
    // DNS failure, no route, CORS-less network drop: the server is unreachable.
    markOffline();
    throw new NetworkError();
  }
  // Gateway errors mean the server (or the link to it) is down, not that the
  // request was wrong.
  if ([502, 503, 504].includes(response.status) && !isAuthPath) {
    markOffline();
    throw new NetworkError('StockDesk is not reachable right now. Try again in a moment.');
  }
  markOnline();

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: response.ok ? null : `Request failed (${response.status})` };
  }

  if (response.status === 401) {
    if (path === '/auth/login' || path === '/auth/login/2fa') {
      // Login failure (password or two-step code) - show the error, don't log out
      throw Object.assign(new Error(data?.error || data?.message || 'Invalid credentials'), { code: data?.code });
    }
    const sessionMessage = data?.error || data?.message || 'Session expired. Please log in again.';
    logout({ message: sessionMessage });
    throw new Error(sessionMessage);
  }

  if (response.status === 403 && data?.needsVerification) {
    const err = new Error(data.message);
    err.needsVerification = true;
    err.maskedEmail = data.email;
    throw err;
  }

  if (response.status === 402 && data?.code === 'SUBSCRIPTION_EXPIRED') {
    // Let the subscription banner refresh so the shop sees why.
    window.dispatchEvent(new CustomEvent('sd:subscription'));
    const err = new Error(data.message);
    err.code = data.code;
    throw err;
  }

  if (!response.ok) {
    throw Object.assign(new Error(data?.error || data?.message || 'Request failed'), { code: data?.code });
  }
  return data;
}

async function printerRequest(path, options = {}) {
  const token = getToken();

  if (!token) {
    logout({ message: 'Session expired. Please log in again.' });
    throw new Error('Session expired. Please log in again.');
  }

  const headers = {
    'Content-Type': 'application/json',
    ...(PRINTER_BRIDGE_KEY ? { 'X-Printer-Bridge-Key': PRINTER_BRIDGE_KEY } : {}),
    ...(options.headers || {}),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(`${PRINTER_API_BASE}${path}`, { ...options, headers });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;

  if (!response.ok) {
    const error = new Error(data?.message || data?.error || 'Printer request failed');
    error.status = response.status;
    error.fallback = Boolean(data?.fallback);
    error.data = data;
    throw error;
  }

  return data;
}

export const login = (body) => request('/auth/login', { method: 'POST', body: JSON.stringify(body) });
export const loginTwoFactor = (body) => request('/auth/login/2fa', { method: 'POST', body: JSON.stringify(body) });
export const twoFactorSetup = () => request('/profile/2fa/setup', { method: 'POST' });
export const twoFactorEnable = (body) => request('/profile/2fa/enable', { method: 'POST', body: JSON.stringify(body) });
export const twoFactorDisable = (body) => request('/profile/2fa/disable', { method: 'POST', body: JSON.stringify(body) });
export const twoFactorRecoveryCodes = (body) => request('/profile/2fa/recovery-codes', { method: 'POST', body: JSON.stringify(body) });
export const signup = (body) => request('/auth/signup', { method: 'POST', body: JSON.stringify(body) });
export const refreshToken = () => request('/auth/refresh', { method: 'POST' });
export const verifyEmail = (body) => request('/auth/verify-email', { method: 'POST', body: JSON.stringify(body) });
export const resendVerification = (body) => request('/auth/resend-verification', { method: 'POST', body: JSON.stringify(body) });
export const forgotPassword = (body) => request('/auth/forgot-password', { method: 'POST', body: JSON.stringify(body) });
export const resetPassword = (body) => request('/auth/reset-password', { method: 'POST', body: JSON.stringify(body) });
export const fetchUsers = () => request('/users');
export const createUser = (body) => request('/users', { method: 'POST', body: JSON.stringify(body) });
export const resetUserPassword = (id, body) => request(`/users/${id}/reset-password`, { method: 'POST', body: JSON.stringify(body) });
export const deleteUser = (id) => request(`/users/${id}`, { method: 'DELETE' });
export const fetchProfile = () => request('/profile');
export const updateProfile = (body) => request('/profile', { method: 'PUT', body: JSON.stringify(body) });
export const changePassword = (body) => request('/profile/change-password', { method: 'POST', body: JSON.stringify(body) });
export const signOutEverywhere = () => request('/profile/sign-out-everywhere', { method: 'POST' });
export const closeAccount = (body) => request('/profile/close-account', { method: 'POST', body: JSON.stringify(body) });
export const fetchPlatformOverview = () => request('/admin/overview');
export const fetchPlatformDashboard = (days) => request(`/admin/dashboard${days ? `?days=${days}` : ''}`);
export const fetchPlatformShops = () => request('/admin/shops');
export const fetchShopDetail = (id) => request(`/admin/shops/${id}`);
export const deleteShop = (id) => request(`/admin/shops/${id}`, { method: 'DELETE' });
export const linkBranch = (shopId, body) => request(`/admin/shops/${shopId}/branches`, { method: 'POST', body: JSON.stringify(body) });
export const unlinkBranch = (shopId) => request(`/admin/shops/${shopId}/branches`, { method: 'DELETE' });
export const renameOrganization = (id, name) => request(`/admin/organizations/${id}`, { method: 'PUT', body: JSON.stringify({ name }) });
// Branches of a business, for its owner.
export const fetchBranches = () => request('/branches');
// Stock moved between branches.
export const fetchTransfers = (status = '') => request(`/transfers${status ? `?status=${status}` : ''}`);
export const fetchTransferDestinations = () => request('/transfers/destinations');
export const fetchDestinationProducts = (shopId) => request(`/transfers/destinations/${shopId}/products`);
export const createTransfer = (body) => request('/transfers', { method: 'POST', body: JSON.stringify(body) });
export const receiveTransfer = (id, body) => request(`/transfers/${id}/receive`, { method: 'POST', body: JSON.stringify(body) });
export const cancelTransfer = (id) => request(`/transfers/${id}/cancel`, { method: 'POST', body: '{}' });
export const fetchBranchStock = (q) => request(`/branches/stock?q=${encodeURIComponent(q)}`);
export const fetchBranchOverview = (start, end) => request(`/branches/overview?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`);
export const createBranch = (body) => request('/branches', { method: 'POST', body: JSON.stringify(body) });
export const switchBranch = (shopId) => request('/branches/switch', { method: 'POST', body: JSON.stringify({ shopId }) });

// Subscription billing (shop side)
export const fetchBillingStatus = () => request('/billing/status');
export const fetchBillingPayments = () => request('/billing/payments');
export const quoteBilling = (payload) => request('/billing/quote', { method: 'POST', body: JSON.stringify(payload) });
export const submitBillingPayment = (payload) => request('/billing/payments', { method: 'POST', body: JSON.stringify(payload) });
export const updateBillingProfile = (payload) => request('/billing/profile', { method: 'PUT', body: JSON.stringify(payload) });

// Subscription billing (platform owner)
export const fetchPlatformBilling = () => request('/admin/billing');
export const updatePlatformBillingConfig = (payload) => request('/admin/billing/config', { method: 'PUT', body: JSON.stringify(payload) });
export const fetchPlatformContacts = () => request('/admin/contacts');
export const fetchShopBilling = (id) => request(`/admin/shops/${id}/billing`);
export const extendShopTrial = (id, days) => request(`/admin/shops/${id}/extend-trial`, { method: 'POST', body: JSON.stringify({ days }) });
export const recordShopPayment = (id, payload) => request(`/admin/shops/${id}/payments`, { method: 'POST', body: JSON.stringify(payload) });
export const createPaymentRequest = (id, payload) => request(`/admin/shops/${id}/payment-requests`, { method: 'POST', body: JSON.stringify(payload) });
export const updateShopProfile = (id, payload) => request(`/admin/shops/${id}/profile`, { method: 'PUT', body: JSON.stringify(payload) });
export const setShopActive = (id, isActive) => request(`/admin/shops/${id}/active`, { method: 'PUT', body: JSON.stringify({ isActive }) });
export const confirmSubscriptionPayment = (paymentId, payload = {}) => request(`/admin/payments/${paymentId}/confirm`, { method: 'POST', body: JSON.stringify(payload) });
export const rejectSubscriptionPayment = (paymentId, note) => request(`/admin/payments/${paymentId}/reject`, { method: 'POST', body: JSON.stringify({ note }) });
export const cancelPaymentRequest = (requestId) => request(`/admin/payment-requests/${requestId}/cancel`, { method: 'POST' });

// Emails from the platform owner to shop owners
export const fetchOwnerMessages = () => request('/admin/messages');
export const previewOwnerMessage = (payload) => request('/admin/messages/preview', { method: 'POST', body: JSON.stringify(payload) });
export const sendOwnerMessage = (payload) => request('/admin/messages', { method: 'POST', body: JSON.stringify(payload) });
export const fetchOwnerMessage = (id) => request(`/admin/messages/${id}`);

// Opens a PDF from the API (invoice, receipt, statement) in a new tab, or
// downloads it where the browser can't show PDFs.
export const openPdf = async (path) => {
  const tab = window.open('', '_blank');
  try {
    const response = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${getToken()}` } });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.message || 'Could not open the document');
    }
    const url = URL.createObjectURL(await response.blob());
    if (tab) tab.location.href = url;
    else window.location.href = url;
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) {
    if (tab) tab.close();
    throw error;
  }
};
export const fetchCustomers = (query = '') => request(`/customers${query}`);
export const createCustomer = (body) => request('/customers', { method: 'POST', body: JSON.stringify(body) });
export const updateCustomer = (id, body) => request(`/customers/${id}`, { method: 'PUT', body: JSON.stringify(body) });
export const fetchCustomerPrices = (id) => request(`/customers/${id}/prices`);
export const saveCustomerPrice = (id, productId, price) => request(`/customers/${id}/prices/${productId}`, { method: 'PUT', body: JSON.stringify({ price }) });
export const deleteCustomerPrice = (id, productId) => request(`/customers/${id}/prices/${productId}`, { method: 'DELETE' });
export const deleteCustomer = (id) => request(`/customers/${id}`, { method: 'DELETE' });
export const fetchCustomerCredit = (id) => request(`/customers/${id}/credit`);
export const recordCreditPayment = (id, body) => request(`/customers/${id}/payments`, { method: 'POST', body: JSON.stringify(body) });
// Old debts from before the shop used StockDesk: { amount, since?, dueDate?, notes? }.
export const addCustomerOldDebt = (id, body) => request(`/customers/${id}/opening-balance`, { method: 'POST', body: JSON.stringify(body) });
export const removeCustomerOldDebt = (id, saleId) => request(`/customers/${id}/opening-balance/${saleId}`, { method: 'DELETE' });
export const recordCustomerReminder = (id, body) => request(`/customers/${id}/reminders`, { method: 'POST', body: JSON.stringify(body) });
export const shareSaleReceipt = (id) => request(`/sales/${id}/share`, { method: 'POST' });
export const emailSaleReceipt = (id, email, saveToCustomer = false) => request(`/sales/${id}/email`, { method: 'POST', body: JSON.stringify({ email, saveToCustomer }) });
// The receipt PDF as a Blob, for sharing the file itself (e.g. to WhatsApp).
export const fetchReceiptBlob = async (saleId) => {
  const token = getToken();
  const response = await fetch(`${API_BASE}/sales/${saleId}/receipt`, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error('Could not load the receipt PDF');
  return response.blob();
};
export const fetchCreditSummary = () => request('/credit/summary');
export const importProducts = (body) => request('/import/products', { method: 'POST', body: JSON.stringify(body) });
export const importCustomers = (body) => request('/import/customers', { method: 'POST', body: JSON.stringify(body) });
export const exportSalesRows = (start, end) => request(`/exports/sales?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&tz=${new Date().getTimezoneOffset()}`);
export const fetchSuppliers = () => request('/suppliers');
export const createSupplier = (body) => request('/suppliers', { method: 'POST', body: JSON.stringify(body) });
export const updateSupplier = (id, body) => request(`/suppliers/${id}`, { method: 'PUT', body: JSON.stringify(body) });
export const deleteSupplier = (id) => request(`/suppliers/${id}`, { method: 'DELETE' });
export const fetchSupplierStatement = (id) => request(`/suppliers/${id}/statement`);
export const paySupplier = (id, body) => request(`/suppliers/${id}/payments`, { method: 'POST', body: JSON.stringify(body) });
export const addSupplierOldDebt = (id, body) => request(`/suppliers/${id}/opening-balance`, { method: 'POST', body: JSON.stringify(body) });
export const removeSupplierOldDebt = (id, purchaseId) => request(`/suppliers/${id}/opening-balance/${purchaseId}`, { method: 'DELETE' });
export const fetchPurchases = ({ supplierId, unpaid, limit = 50, offset = 0 } = {}) => {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (supplierId) params.set('supplierId', String(supplierId));
  if (unpaid) params.set('unpaid', '1');
  return request(`/purchases?${params}`);
};
export const fetchPurchase = (id) => request(`/purchases/${id}`);
export const createPurchase = (body) => request('/purchases', { method: 'POST', body: JSON.stringify(body) });
export const downloadReceipt = async (saleId) => {
  try {
    const token = getToken();
    if (!token) {
      throw new Error('Not authenticated');
    }
    const response = await fetch(`${import.meta.env.VITE_API_URL || 'http://localhost:4000/api'}/sales/${saleId}/receipt`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new Error('Failed to download receipt');
    }
    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `receipt-${saleId}.pdf`;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
  } catch (error) {
    alert(`Error downloading receipt: ${error.message}`);
  }
};
export const fetchProducts = (query = '') => request(`/products${query}`);
export const createProduct = (body) => request('/products', { method: 'POST', body: JSON.stringify(body) });
export const updateProduct = (id, body) => request(`/products/${id}`, { method: 'PUT', body: JSON.stringify(body) });
export const deleteProduct = (id) => request(`/products/${id}`, { method: 'DELETE' });
export const fetchSettings = () => request('/settings');
export const saveSettings = (body) => request('/settings', { method: 'PUT', body: JSON.stringify(body) });
export const fetchMyShop = () => request('/shops/me');
export const updateMyShop = (body) => request('/shops/me', { method: 'PUT', body: JSON.stringify(body) });
export const verifyMyShopWhatsapp = (body) => request('/shops/me/whatsapp/verify', { method: 'POST', body: JSON.stringify(body) });
export const fetchReports = () => request('/reports/daily');
// Paged: { q, limit, offset }. Search matches receipt number, customer or cashier.
export const fetchSales = ({ q = '', limit = 100, offset = 0 } = {}) => {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (q) params.set('q', q);
  return request(`/sales?${params}`);
};
export const fetchSale = (id) => request(`/sales/${id}`);
export const createSale = (body) => request('/sales', { method: 'POST', body: JSON.stringify(body) });
export const closeBusinessDay = () => request('/sales/close-day', { method: 'POST' });
export const fetchDayClosures = () => request('/sales/day-closures');
export const fetchTill = () => request('/till/current');
export const openTill = (body) => request('/till/open', { method: 'POST', body: JSON.stringify(body) });
export const addTillMovement = (body) => request('/till/movements', { method: 'POST', body: JSON.stringify(body) });
export const closeTill = (body) => request('/till/close', { method: 'POST', body: JSON.stringify(body) });
export const fetchTillSessions = (limit = 30) => request(`/till/sessions?limit=${limit}`);
export const fetchTillSession = (id) => request(`/till/sessions/${id}`);
export const fetchQuotations = (query = '') => request(`/quotations${query ? `?${query}` : ''}`);
export const fetchQuotation = (id) => request(`/quotations/${id}`);
export const createQuotation = (body) => request('/quotations', { method: 'POST', body: JSON.stringify(body) });
export const updateQuotation = (id, body) => request(`/quotations/${id}`, { method: 'PUT', body: JSON.stringify(body) });
export const cancelQuotation = (id) => request(`/quotations/${id}/cancel`, { method: 'POST' });
export const shareQuotation = (id) => request(`/quotations/${id}/share`, { method: 'POST' });
export const createReturn = (saleId, body) => request(`/sales/${saleId}/return`, { method: 'POST', body: JSON.stringify(body) });
export const fetchReturns = () => request('/sales/returns');
// by: 'units' (default) or 'profit' (admins only).
export const fetchBestSelling = (by = 'units') => request(by === 'profit' ? '/reports/best-selling?by=profit' : '/reports/best-selling');
export const fetchCashierReport = () => request('/reports/by-cashier');
export const fetchDashboardSummary = () => request('/reports/summary');
export const fetchDashboardStats = () => request('/reports/dashboard-stats');
export const fetchRangeReport = (start, end) => request(`/reports/range?start=${start}&end=${end}`);
export const fetchPaymentsByMethod = (start, end = start) => request(`/reports/payments?start=${start}&end=${end}`);
export const fetchSlowStock = (days = 60) => request(`/reports/slow-stock?days=${days}`);
export const fetchStockRunway = (days = 30) => request(`/reports/stock-runway?days=${days}`);
export const fetchBelowCost = (days = 30) => request(`/reports/below-cost?days=${days}`);
export const fetchCustomerSales = (customerId) => request(`/reports/customer/${customerId}`);
export const fetchExpenses = (start, end) => request(`/expenses${start && end ? `?start=${start}&end=${end}` : ''}`);
export const createExpense = (body) => request('/expenses', { method: 'POST', body: JSON.stringify(body) });
export const updateExpense = (id, body) => request(`/expenses/${id}`, { method: 'PUT', body: JSON.stringify(body) });
export const deleteExpense = (id) => request(`/expenses/${id}`, { method: 'DELETE' });
export const restockProduct = (id, body) => request(`/products/${id}/restock`, { method: 'POST', body: JSON.stringify(body) });
export const fetchStockHistory = (id) => request(`/products/${id}/stock-history`);
export const restockCategory = (body) => request('/products/restock-category', { method: 'POST', body: JSON.stringify(body) });
export const fetchPrinterStatus = () => printerRequest('/printer/status');
export const configurePrinter = (body) => printerRequest('/printer/configure', { method: 'POST', body: JSON.stringify(body) });
export const testPrinter = () => printerRequest('/printer/test', { method: 'POST' });
export const disconnectPrinter = () => printerRequest('/printer/disconnect', { method: 'POST' });
export const printReceiptToPrinter = async (saleId) => {
  if (!USE_EXTERNAL_PRINTER_BRIDGE) {
    return printerRequest('/printer/print-receipt', { method: 'POST', body: JSON.stringify({ saleId }) });
  }

  const [sale, settings] = await Promise.all([fetchSale(saleId), fetchSettings()]);
  const payload = buildPrinterPayloadFromSale(sale, settings);

  return printerRequest('/printer/print-receipt', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
};

export const sendWhatsappReceipt = (saleId, to) => printerRequest('/printer/send-whatsapp', { method: 'POST', body: JSON.stringify({ saleId, to }) });

// Generic api object for pages that need flexible GET/POST calls
export const api = {
  get: async (path) => { const data = await request(path); return { data }; },
  post: async (path, body) => { const data = await request(path, { method: 'POST', body: JSON.stringify(body) }); return { data }; },
};
