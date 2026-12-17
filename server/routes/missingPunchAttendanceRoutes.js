const express = require('express');
const router = express.Router();
const { getMissingPunchAttendance } = require('../controllers/missingPunchAttendanceController');

router.get('/', getMissingPunchAttendance);

module.exports = router;