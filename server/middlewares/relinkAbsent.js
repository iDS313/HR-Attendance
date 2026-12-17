const { linkAbsentRecords } = require('../services/absentAttendanceService');

// After any successful leave / regularization change, refresh the ids
module.exports = (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'OPTIONS') {
        res.on('finish', () => {
            if (res.statusCode < 400) {
                linkAbsentRecords().catch((error) =>
                    console.error('Absent link failed:', error.message)
                );
            }
        });
    }
    next();
};