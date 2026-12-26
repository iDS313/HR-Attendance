const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createBranch,
  getBranchById,
  getAllBranches,
  getPaginatedBranches,
  updateBranch,
  deleteBranch,
} = require('../controllers/branchController');

router.post('/', auth, createBranch);
router.get('/paginated', getPaginatedBranches);
router.get('/:id', getBranchById);
router.get('/', getAllBranches);
router.put('/:id', auth, updateBranch);
router.delete('/:id', auth, deleteBranch);

module.exports = router;