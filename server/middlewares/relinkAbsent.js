const { linkAbsentRecords } = require('../services/absentAttendanceService');
const { linkHalfDayRecords } = require('../services/halfDayAttendanceService');
const { linkMissingPunchRecords } = require('../services/missingPunchAttendanceService');

// After any successful leave / regularization change, refresh the ids
module.exports = (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'OPTIONS') {
        res.on('finish', () => {
            if (res.statusCode < 400) {
                linkAbsentRecords().catch((error) =>
                    console.error('Absent link failed:', error.message)
                );
                linkHalfDayRecords().catch((error) =>
                    console.error('Half day link failed:', error.message)
                );
                linkMissingPunchRecords().catch((error) =>
                    console.error('Missing punch link failed:', error.message)
                );
            }
        });
    }
    next();
};