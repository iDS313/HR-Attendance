const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createContactType,
  getContactTypeById,
  getAllContactTypes,
  getPaginatedContactTypes,
  updateContactType,
  deleteContactType,
} = require('../controllers/contactTypeController');

router.post('/', auth, createContactType);
router.get('/paginated', getPaginatedContactTypes);
router.get('/:id', getContactTypeById);
router.get('/', getAllContactTypes);
router.put('/:id', auth, updateContactType);
router.delete('/:id', auth, deleteContactType);

module.exports = router;