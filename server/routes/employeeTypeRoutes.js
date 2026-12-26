const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createEmployeeType,
  getEmployeeTypeById,
  getAllEmployeeTypes,
  getPaginatedEmployeeTypes,
  updateEmployeeType,
  deleteEmployeeType,
} = require('../controllers/employeeTypeController');

router.post('/', auth, createEmployeeType);
router.get('/paginated', getPaginatedEmployeeTypes);
router.get('/:id', getEmployeeTypeById);
router.get('/', getAllEmployeeTypes);
router.put('/:id', auth, updateEmployeeType);
router.delete('/:id', auth, deleteEmployeeType);

module.exports = router;