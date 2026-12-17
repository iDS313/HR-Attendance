// Run: node scripts/backfillLateEarlyAttendance.js
require('dotenv').config();
const { sequelize } = require('../db/SequelizeDB');
const { backfillLateEarlyAttendance } = require('../services/lateEarlyAttendanceService');

backfillLateEarlyAttendance()
    .then((r) => console.log('Backfill done:', r))
    .catch((e) => { console.error('Backfill failed:', e); process.exitCode = 1; })
    .finally(() => sequelize.close());