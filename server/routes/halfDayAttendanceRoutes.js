const express = require('express');
const router = express.Router();
const { getHalfDayAttendance } = require('../controllers/halfDayAttendanceController');

router.get('/', getHalfDayAttendance);

module.exports = router;