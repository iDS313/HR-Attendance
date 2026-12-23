const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createDegree,
  getDegreeById,
  getAllDegrees,
  getPaginatedDegrees,
  updateDegree,
  deleteDegree,
} = require('../controllers/degreeController');

router.post('/', auth, createDegree);
router.get('/paginated', getPaginatedDegrees);
router.get('/:id', getDegreeById);
router.get('/', getAllDegrees);
router.put('/:id', auth, updateDegree);
router.delete('/:id', auth, deleteDegree);

module.exports = router;