const express = require('express');
const router = express.Router();
const { getLateEarlyAttendance } = require('../controllers/lateEarlyAttendanceController');

router.get('/', getLateEarlyAttendance);

module.exports = router;