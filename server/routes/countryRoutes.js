const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createCountry,
  getCountryById,
  getAllCountries,
  getPaginatedCountries,
  updateCountry,
  deleteCountry,
} = require('../controllers/countryController');

router.post('/', auth, createCountry);
router.get('/paginated', getPaginatedCountries);
router.get('/:id', getCountryById);
router.get('/', getAllCountries);
router.put('/:id', auth, updateCountry);
router.delete('/:id', auth, deleteCountry);

module.exports = router;