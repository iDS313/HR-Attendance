const router = require('express').Router();
const { getMyAttendanceReport } = require('../controllers/employeeAttendanceReport.controller');
const auth = require("../middlewares/authMiddleware");
// Mounted at /api/employee/attendance/my-reports
// Valid types: late-early, half-day, missing-punch, absent
router.get('/all/:type', auth, getMyAttendanceReport);

module.exports = router;