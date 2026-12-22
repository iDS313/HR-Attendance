const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createDesignation,
  getDesignationById,
  getAllDesignations,
  getPaginatedDesignations,
  updateDesignation,
  deleteDesignation,
  getHODsByDepartment,
} = require('../controllers/designationController');

router.post('/', auth, createDesignation);
router.get('/paginated', getPaginatedDesignations);
router.get('/:id', getDesignationById);
router.get('/', getAllDesignations);
router.put('/:id', auth, updateDesignation);
router.delete('/:id', auth, deleteDesignation);
router.get('/hods/:department_id', auth, getHODsByDepartment);

module.exports = router;