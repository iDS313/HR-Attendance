const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createBloodGroup,
  getBloodGroupById,
  getAllBloodGroups,
  getPaginatedBloodGroups,
  updateBloodGroup,
  deleteBloodGroup,
} = require('../controllers/bloodGroupController');

router.post('/', auth, createBloodGroup);
router.get('/paginated', getPaginatedBloodGroups);
router.get('/:id', getBloodGroupById);
router.get('/', getAllBloodGroups);
router.put('/:id', auth, updateBloodGroup);
router.delete('/:id', auth, deleteBloodGroup);

module.exports = router;