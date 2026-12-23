const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createGender,
  getGenderById,
  getAllGenders,
  getPaginatedGenders,
  updateGender,
  deleteGender,
} = require('../controllers/genderController');

router.post('/', auth, createGender);
router.get('/paginated', getPaginatedGenders);
router.get('/:id', getGenderById);
router.get('/', getAllGenders);
router.put('/:id', auth, updateGender);
router.delete('/:id', auth, deleteGender);

module.exports = router;