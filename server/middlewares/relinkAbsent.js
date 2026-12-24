const { linkAbsentRecords } = require('../services/absentAttendanceService');
const { linkHalfDayRecords } = require('../services/halfDayAttendanceService');
const { linkMissingPunchRecords } = require('../services/missingPunchAttendanceService');
const { linkLateEarlyRecords } = require('../services/lateEarlyAttendanceService');
const { linkUnpaidLeaveRecords } = require('../services/unpaidLeaveAttendanceService');

// After any successful leave / regularization change, refresh the ids
module.exports = (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'OPTIONS') {
        res.on('finish', () => {
            if (res.statusCode < 400) {
                linkAbsentRecords().catch((e) => console.error('Absent link failed:', e.message));
                linkHalfDayRecords().catch((e) => console.error('Half day link failed:', e.message));
                linkMissingPunchRecords().catch((e) => console.error('Missing punch link failed:', e.message));
                linkLateEarlyRecords().catch((e) => console.error('Late/early link failed:', e.message));
                linkUnpaidLeaveRecords().catch((e) => console.error('Unpaid leave link failed:', e.message));
            }
        });
    }
    next();
};