// Run: node scripts/backfillHalfDayAttendance.js
require('dotenv').config();
const { sequelize } = require('../db/SequelizeDB');
const { backfillHalfDayAttendance } = require('../services/halfDayAttendanceService');

backfillHalfDayAttendance()
    .then((result) => console.log('Backfill done:', result))
    .catch((error) => {
        console.error('Backfill failed:', error);
        process.exitCode = 1;
    })
    .finally(() => sequelize.close());