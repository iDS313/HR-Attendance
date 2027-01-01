// Run: node scripts/backfillsinglepunch.js
require('dotenv').config();
const { sequelize } = require('../db/SequelizeDB');
const { backfillMissingPunchAttendance } = require('../services/missingPunchAttendanceService');

backfillMissingPunchAttendance()
    .then((r) => console.log('Backfill done:', r))
    .catch((e) => { console.error('Backfill failed:', e); process.exitCode = 1; })
    .finally(() => sequelize.close());
