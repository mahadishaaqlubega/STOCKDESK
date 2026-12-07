const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { syncOwnerLogins } = require('../utils/branches');
const {
  User,
  Shop,
  Setting,
  Product,
  Sale,
  Customer,
  PendingSignup,
  SaleItem,
  SaleReturn,
  SaleReturnItem,
  CreditPayment,
  Receipt,
  DayClosure,
  TillSession,
  TillMovement,
  Quotation,
  Expense,
  StockIn,
  StockReconciliation,
  Audit,
  sequelize,
  Supplier,
  Purchase,
  PurchaseItem,
  SupplierPayment,
} = require('../models');
const { Op } = require('sequelize');
const { escapeLike } = require('../utils/sql');
const { passwordProblem } = require('../utils/password');
const { signToken } = require('../utils/token');
const auditController = require('./auditController');
const { sendVerificationEmail } = require('../services/emailService');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATA_URL_REGEX = /^data:image\/(png|jpeg|webp|gif);base64,/;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2 MB decoded

function toProfile(user, shop, extra = {}) {
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    email: user.email,
    role: user.role,
    shopId: user.shopId,
    shop: shop
      ? { id: shop.id, name: shop.name, slug: shop.slug }
      : null,
    avatarUrl: user.avatarUrl,
    isVerified: user.isVerified,
    createdAt: user.createdAt,
    twoFactorEnabled: Boolean(user.totpEnabledAt && user.totpSecret),
    recoveryCodesLeft: Array.isArray(user.totpRecoveryCodes) ? user.totpRecoveryCodes.length : 0,
    ...extra,
  };
}

exports.getProfile = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    let shop = null;
    let shopDetails = null;
    let stats = null;

    if (user.shopId) {
      shop = await Shop.findByPk(user.shopId, { attributes: ['id', 'name', 'slug'] });
      const setting = await Setting.findOne({ where: { shopId: user.shopId } });
      shopDetails = setting
        ? {
            shopName: setting.shopName,
            address: setting.address || '',
            phone: setting.phone || '',
            currency: setting.currency || 'USD',
          }
        : null;

      const [products, sales, customers] = await Promise.all([
        Product.count({ where: { shopId: user.shopId } }),
        Sale.count({ where: { shopId: user.shopId, isOpeningBalance: false } }),
        Customer.count({ where: { shopId: user.shopId } }),
      ]);
      stats = { products, sales, customers };
    }

    res.json(
      toProfile(user, shop, {
        shopDetails,
        stats,
        emailVerified: user.isVerified,
      })
    );
  } catch (error) {
    next(error);
  }
};

exports.changePassword = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const { currentPassword, newPassword, confirmPassword } = req.body;
    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ message: 'Current password, new password, and confirm password are required' });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ message: 'Passwords do not match' });
    }

    const newPasswordProblem = passwordProblem(newPassword);
    if (newPasswordProblem) {
      return res.status(400).json({ message: newPasswordProblem });
    }

    const valid = await bcrypt.compare(currentPassword, user.password);
    if (!valid) {
      return res.status(400).json({ message: 'Current password is incorrect' });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    // End every other session; this device gets a fresh token below.
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    // A business owner's logins in the other branches take it too.
    await syncOwnerLogins(user, { endSessions: true });

    res.json({ message: 'Password updated. Other devices have been signed out.', token: signToken(user) });
  } catch (error) {
    next(error);
  }
};

// POST /api/profile/sign-out-everywhere - ends every session of this user,
// including this one (lost phone, shared computer).
exports.signOutEverywhere = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    await syncOwnerLogins(user, { endSessions: true });
    await auditController.logAction(user.id, user.shopId, 'SIGN_OUT_ALL', 'USER', user.id, {}, req);
    res.json({ message: 'Signed out on every device.' });
  } catch (error) {
    next(error);
  }
};

exports.updateProfile = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const { name, email, avatarUrl } = req.body;
    const updates = {};

    if (name !== undefined) {
      const normalizedName = String(name).trim();
      if (!normalizedName) {
        return res.status(400).json({ message: 'Name is required' });
      }
      updates.name = normalizedName;
    }

    if (email !== undefined) {
      if (email === null || String(email).trim() === '') {
        updates.email = null;
        updates.isVerified = false;
        updates.verificationToken = null;
      } else {
        const normalizedEmail = String(email).trim().toLowerCase();
        if (!EMAIL_REGEX.test(normalizedEmail)) {
          return res.status(400).json({ message: 'Please enter a valid email address' });
        }

        const existing = await User.findOne({
          where: { email: { [Op.iLike]: escapeLike(normalizedEmail) }, id: { [Op.ne]: user.id } },
        });
        if (existing) {
          return res.status(409).json({ message: 'An account with this email already exists' });
        }

        const pendingEmail = await PendingSignup.findOne({ where: { email: { [Op.iLike]: escapeLike(normalizedEmail) } } });
        if (pendingEmail) {
          return res.status(409).json({ message: 'That email is pending verification on another signup. Please try a different email.' });
        }

        // Only (re)verify when the address actually changes.
        const currentEmail = user.email ? String(user.email).toLowerCase() : '';
        if (normalizedEmail !== currentEmail) {
          updates.email = normalizedEmail;
          updates.isVerified = false;
          updates.verificationToken = crypto.randomBytes(32).toString('hex');
        }
      }
    }

    if (avatarUrl !== undefined) {
      if (avatarUrl === null || avatarUrl === '') {
        updates.avatarUrl = null;
      } else {
        if (typeof avatarUrl !== 'string' || !DATA_URL_REGEX.test(avatarUrl)) {
          return res.status(400).json({ message: 'Avatar must be a PNG, JPEG, WebP, or GIF image' });
        }
        const base64 = avatarUrl.split(',')[1] || '';
        try {
          const decoded = Buffer.from(base64, 'base64');
          if (decoded.length > MAX_AVATAR_BYTES) {
            return res.status(400).json({ message: 'Avatar image is too large. Please use an image under 2 MB.' });
          }
        } catch (err) {
          return res.status(400).json({ message: 'Avatar image data is invalid' });
        }
        updates.avatarUrl = avatarUrl;
      }
    }

    if (Object.keys(updates).length > 0) {
      await user.update(updates);
    }

    const shop = user.shopId
      ? await Shop.findByPk(user.shopId, { attributes: ['id', 'name', 'slug'] })
      : null;

    let verificationEmailSent = false;
    let verificationWarning = null;
    if (updates.email !== undefined && updates.email !== null && updates.verificationToken) {
      try {
        await sendVerificationEmail(updates.email, updates.verificationToken, {
          name: user.name,
          shopName: shop?.name,
        });
        verificationEmailSent = true;
      } catch (emailError) {
        console.error('Failed to send profile verification email:', emailError.message);
        verificationWarning =
          'Your email was saved, but the verification link could not be sent right now. You can resend it from the Profile page.';
      }
    }

    const profile = toProfile(user, shop, {
      emailVerified: user.isVerified,
      verificationPending: Boolean(updates.verificationToken),
      verificationEmailSent,
    });
    if (verificationWarning) {
      profile.message = verificationWarning;
    }

    res.json(profile);
  } catch (error) {
    next(error);
  }
};

// Delete the caller's own account after verifying their password and a
// confirmation flag. If the account is the last user of a shop, the shop and
// its data are removed as well so no orphaned tenant remains.
exports.closeAccount = async (req, res, next) => {
  // Opened inside try: if the pool is exhausted the error must reach
  // next() instead of escaping as an unhandled rejection.
  let transaction;
  try {
    transaction = await sequelize.transaction();
    const user = await User.findByPk(req.user.id, { transaction });
    if (!user) {
      await transaction.rollback();
      return res.status(404).json({ message: 'Account not found' });
    }

    const { currentPassword, confirm } = req.body;
    if (!currentPassword || confirm !== true) {
      await transaction.rollback();
      return res.status(400).json({ message: 'Password and confirmation are required to close the account.' });
    }

    const valid = await bcrypt.compare(currentPassword, user.password);
    if (!valid) {
      await transaction.rollback();
      return res.status(400).json({ message: 'Current password is incorrect' });
    }

    // Only the last remaining user of a shop triggers shop cleanup. Other
    // staff/team accounts are left intact.
    let deleteShop = false;
    if (user.shopId) {
      const remainingUsers = await User.count({ where: { shopId: user.shopId, id: { [require('sequelize').Op.ne]: user.id } }, transaction });
      deleteShop = remainingUsers === 0;
    }

    if (deleteShop) {
      const shopId = user.shopId;
      await SaleReturnItem.destroy({ where: { shopId }, transaction });
      await SaleReturn.destroy({ where: { shopId }, transaction });
      await Receipt.destroy({ where: { shopId }, transaction });
      await CreditPayment.destroy({ where: { shopId }, transaction });
      await SaleItem.destroy({ where: { shopId }, transaction });
      await Sale.destroy({ where: { shopId }, transaction });
      await Quotation.destroy({ where: { shopId }, transaction });
      await TillMovement.destroy({ where: { shopId }, transaction });
      await TillSession.destroy({ where: { shopId }, transaction });
      await DayClosure.destroy({ where: { shopId }, transaction });
      await StockReconciliation.destroy({ where: { shopId }, transaction });
      // Supplier records reference products, so they go first.
      await SupplierPayment.destroy({ where: { shopId }, transaction });
      await PurchaseItem.destroy({ where: { shopId }, transaction });
      await Purchase.destroy({ where: { shopId }, transaction });
      await Supplier.destroy({ where: { shopId }, transaction });
      await StockIn.destroy({ where: { shopId }, transaction });
      await Audit.destroy({ where: { shopId }, transaction });
      await Expense.destroy({ where: { shopId }, transaction });
      await Product.destroy({ where: { shopId }, transaction });
      await Customer.destroy({ where: { shopId }, transaction });
      await Setting.destroy({ where: { shopId }, transaction });
      await Shop.destroy({ where: { id: shopId }, transaction });
    }

    await user.destroy({ transaction });
    await transaction.commit();

    res.json({ message: 'Your account has been closed.' });
  } catch (error) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }
    next(error);
  }
};

// ── Two-step sign-in ─────────────────────────────────────────────────────────
// Wrong passwords and codes answer 400, never 401: a 401 makes the app sign
// the user out.

const totp = require('../utils/totp');
const twoFactor = require('../services/twoFactor');

async function confirmPassword(user, password) {
  if (!password || !(await bcrypt.compare(String(password), user.password))) {
    throw Object.assign(new Error('Your password is not right.'), { status: 400 });
  }
}

function newRecoveryCodes() {
  const codes = totp.generateRecoveryCodes();
  return { codes, hashes: codes.map(totp.hashRecoveryCode) };
}

// POST /api/profile/2fa/setup - a new secret to scan; nothing changes until
// it is confirmed with a code.
exports.twoFactorSetup = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (twoFactor.isEnabled(user)) return res.status(409).json({ message: 'Two-step sign-in is already on.' });
    const secret = totp.generateSecret();
    await user.update({ totpPendingSecret: totp.encryptSecret(secret) });
    await syncOwnerLogins(user);
    res.json({ secret, otpauthUrl: totp.otpauthUrl({ secret, account: user.email || user.username }) });
  } catch (error) {
    next(error);
  }
};

// POST /api/profile/2fa/enable { password, code }
exports.twoFactorEnable = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await confirmPassword(user, req.body.password);
    const pending = totp.decryptSecret(user.totpPendingSecret);
    if (!pending) return res.status(409).json({ message: 'Start the set-up again.' });
    const step = totp.verifyTotp(pending, req.body.code);
    if (step == null) return res.status(400).json({ message: 'That code is not right. Enter the newest code from the app.' });
    const { codes, hashes } = newRecoveryCodes();
    await user.update({
      totpSecret: user.totpPendingSecret,
      totpPendingSecret: null,
      totpEnabledAt: new Date(),
      totpLastStep: step,
      totpRecoveryCodes: hashes,
    });
    await syncOwnerLogins(user);
    await auditController.logAction(user.id, user.shopId, 'TWO_STEP_ON', 'USER', user.id, {}, req);
    res.json({ recoveryCodes: codes });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};

// POST /api/profile/2fa/disable { password, code }
exports.twoFactorDisable = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (!twoFactor.isEnabled(user)) return res.status(409).json({ message: 'Two-step sign-in is already off.' });
    await confirmPassword(user, req.body.password);
    if (!twoFactor.checkSecondFactor(user, req.body.code)) return res.status(400).json({ message: 'That code is not right.' });
    await user.update({ totpSecret: null, totpPendingSecret: null, totpEnabledAt: null, totpLastStep: null, totpRecoveryCodes: null });
    await syncOwnerLogins(user);
    await auditController.logAction(user.id, user.shopId, 'TWO_STEP_OFF', 'USER', user.id, {}, req);
    res.json({ message: 'Two-step sign-in is off.' });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};

// POST /api/profile/2fa/recovery-codes { password, code } - replaces them all.
exports.twoFactorRecoveryCodes = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (!twoFactor.isEnabled(user)) return res.status(409).json({ message: 'Turn on two-step sign-in first.' });
    await confirmPassword(user, req.body.password);
    const check = twoFactor.checkSecondFactor(user, req.body.code);
    if (!check) return res.status(400).json({ message: 'That code is not right.' });
    const { codes, hashes } = newRecoveryCodes();
    await user.update({ ...(check.via === 'app' ? check.updates : {}), totpRecoveryCodes: hashes });
    await syncOwnerLogins(user);
    await auditController.logAction(user.id, user.shopId, 'TWO_STEP_NEW_CODES', 'USER', user.id, {}, req);
    res.json({ recoveryCodes: codes });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};
