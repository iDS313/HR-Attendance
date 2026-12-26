const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createVendorDetails,
  getVendorDetailsById,
  getAllVendorDetails,
  getPaginatedVendorDetails,
  updateVendorDetails,
  deleteVendorDetails,
} = require('../controllers/vendorDetailsController');

router.post('/', auth, createVendorDetails);
router.get('/paginated', getPaginatedVendorDetails); // must precede '/:id'
router.get('/:id', getVendorDetailsById);
router.get('/', getAllVendorDetails);
router.put('/:id', auth, updateVendorDetails);
router.delete('/:id', auth, deleteVendorDetails);

module.exports = router;