const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createBankAccountType,
  getBankAccountTypeById,
  getAllBankAccountTypes,
  getPaginatedBankAccountTypes,
  updateBankAccountType,
  deleteBankAccountType,
} = require('../controllers/bankAccountTypeController');

router.post('/', auth, createBankAccountType);
router.get('/paginated', getPaginatedBankAccountTypes);
router.get('/:id', getBankAccountTypeById);
router.get('/', getAllBankAccountTypes);
router.put('/:id', auth, updateBankAccountType);
router.delete('/:id', auth, deleteBankAccountType);

module.exports = router;