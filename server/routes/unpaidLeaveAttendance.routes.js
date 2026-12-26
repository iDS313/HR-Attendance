const router = require('express').Router();

const {
    getUnpaidLeaveAttendance
} = require('../controllers/unpaidLeaveAttendanceController');

// Add your existing authentication/authorization middleware if required.
router.get('/', getUnpaidLeaveAttendance);

module.exports = router;