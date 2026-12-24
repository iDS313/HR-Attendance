const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');

const {
  createDepartment,
  getDepartmentById,
  getAllDepartments,
  getPaginatedDepartments,
  updateDepartment,
  deleteDepartment,
} = require('../controllers/departmentController');

router.post('/', auth, createDepartment);
router.get('/paginated', getPaginatedDepartments);
router.get('/:id', getDepartmentById);
router.get('/', getAllDepartments);
router.put('/:id', auth, updateDepartment);
router.delete('/:id', auth, deleteDepartment);

module.exports = router;