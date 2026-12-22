const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createState,
  getStateById,
  getAllStates,
  getPaginatedStates,
  updateState,
  deleteState,
} = require('../controllers/stateController');

router.post('/', auth, createState);
router.get('/paginated', getPaginatedStates);
router.get('/:id', getStateById);
router.get('/', getAllStates);
router.put('/:id', auth, updateState);
router.delete('/:id', auth, deleteState);

module.exports = router;