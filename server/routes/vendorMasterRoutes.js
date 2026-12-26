const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createVendorType,
  getVendorTypeById,
  getAllVendorTypes,
  getPaginatedVendorTypes,
  updateVendorType,
  deleteVendorType,
} = require('../controllers/vendorMasterController');

router.post('/', auth, createVendorType);
router.get('/paginated', getPaginatedVendorTypes); // must precede '/:id'
router.get('/:id', getVendorTypeById);
router.get('/', getAllVendorTypes);
router.put('/:id', auth, updateVendorType);
router.delete('/:id', auth, deleteVendorType);

module.exports = router;