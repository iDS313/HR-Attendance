const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createCompany,
  getCompanyById,
  getAllCompanies,
  getPaginatedCompanies,
  updateCompany,
  deleteCompany
} = require('../controllers/companiesController');

// Company routes
router.post('/companies', auth, createCompany);
router.get('/companies', getAllCompanies);
router.get('/companies/paginated', getPaginatedCompanies);
router.get('/companies/:id', getCompanyById);
router.put('/companies/:id', auth, updateCompany);
router.delete('/companies/:id', auth, deleteCompany);

module.exports = router;