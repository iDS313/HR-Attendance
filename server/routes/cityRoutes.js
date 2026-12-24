const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createCity,
  getCityById,
  getAllCities,
  getPaginatedCities,
  updateCity,
  deleteCity,
} = require('../controllers/cityController');

router.post('/', auth, createCity);
router.get('/paginated', getPaginatedCities);
router.get('/:id', getCityById);
router.get('/', getAllCities);
router.put('/:id', auth, updateCity);
router.delete('/:id', auth, deleteCity);

module.exports = router;