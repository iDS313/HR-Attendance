const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createNationality,
  getNationalityById,
  getAllNationalities,
  getPaginatedNationalities,
  updateNationality,
  deleteNationality,
} = require('../controllers/nationalityController');

router.post('/', auth, createNationality);
router.get('/paginated', getPaginatedNationalities);
router.get('/:id', getNationalityById);
router.get('/', getAllNationalities);
router.put('/:id', auth, updateNationality);
router.delete('/:id', auth, deleteNationality);

module.exports = router;