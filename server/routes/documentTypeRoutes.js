const express = require('express');
const router = express.Router();
const auth = require('../middlewares/authMiddleware');
const {
  createDocumentType,
  getDocumentTypeById,
  getAllDocumentTypes,
  getPaginatedDocumentTypes,
  updateDocumentType,
  deleteDocumentType,
} = require('../controllers/documentTypeController');

router.post('/', auth, createDocumentType);
router.get('/paginated', getPaginatedDocumentTypes);
router.get('/:id', getDocumentTypeById);
router.get('/', getAllDocumentTypes);
router.put('/:id', auth, updateDocumentType);
router.delete('/:id', auth, deleteDocumentType);

module.exports = router;