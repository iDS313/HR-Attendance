const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createMaritalStatus,
  getMaritalStatusById,
  getAllMaritalStatuses,
  getPaginatedMaritalStatuses,
  updateMaritalStatus,
  deleteMaritalStatus,
} = require('../controllers/maritalStatusController');

router.post('/', auth, createMaritalStatus);
router.get('/paginated', getPaginatedMaritalStatuses);
router.get('/:id', getMaritalStatusById);
router.get('/', getAllMaritalStatuses);
router.put('/:id', auth, updateMaritalStatus);
router.delete('/:id', auth, deleteMaritalStatus);

module.exports = router;