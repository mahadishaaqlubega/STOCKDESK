const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const { authorize } = require('../middleware/roles');
const customerController = require('../controllers/customerController');
const creditController = require('../controllers/creditController');

router.get('/', authenticate, customerController.listCustomers);
router.get('/:id', authenticate, customerController.getCustomer);
router.get('/:id/prices', authenticate, customerController.listPrices);
router.get('/:id/statement.pdf', authenticate, authorize(['Admin', 'Staff']), customerController.statementPdf);
router.put('/:id/prices/:productId', authenticate, authorize(['Admin']), customerController.setPrice);
router.delete('/:id/prices/:productId', authenticate, authorize(['Admin']), customerController.deletePrice);
router.get('/:id/credit', authenticate, authorize(['Admin', 'Staff']), creditController.customerStatement);
router.post('/:id/reminders', authenticate, authorize(['Admin', 'Staff']), customerController.recordReminder);
router.post('/:id/payments', authenticate, authorize(['Admin', 'Staff']), creditController.recordPayment);
// Old debts from before the shop used StockDesk: the owner only.
router.post('/:id/opening-balance', authenticate, authorize(['Admin']), creditController.addOpeningBalance);
router.delete('/:id/opening-balance/:saleId', authenticate, authorize(['Admin']), creditController.removeOpeningBalance);
router.post('/', authenticate, authorize(['Admin', 'Staff']), customerController.createCustomer);
router.put('/:id', authenticate, authorize(['Admin', 'Staff']), customerController.updateCustomer);
router.delete('/:id', authenticate, authorize(['Admin']), customerController.deleteCustomer);

module.exports = router;