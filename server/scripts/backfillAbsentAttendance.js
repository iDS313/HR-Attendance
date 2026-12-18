// Run: node scripts/backfillAbsentAttendance.js
require('dotenv').config();
const { sequelize } = require('../db/SequelizeDB');
const { backfillAbsentAttendance } = require('../services/absentAttendanceService');

backfillAbsentAttendance()
    .then((result) => console.log('Backfill done:', result))
    .catch((error) => {
        console.error('Backfill failed:', error);
        process.exitCode = 1;
    })
    .finally(() => sequelize.close());