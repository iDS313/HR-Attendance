const router = require('express').Router();
const { getAbsentAttendance } = require('../controllers/absentAttendanceController');

// Add your auth middleware here
router.get('/', getAbsentAttendance);

module.exports = router;