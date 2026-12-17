const cron = require('node-cron');
const { syncRecentMissingPunchAttendance } = require('../services/missingPunchAttendanceService');

// Every day 09:40 AM IST
const SCHEDULE = '40 9 * * *';

let isRunning = false;

async function run(source) {
    if (isRunning) return;
    isRunning = true;
    try {
        console.log(`[CRON] missing_punch_attendance started (${source})`);
        const result = await syncRecentMissingPunchAttendance();
        console.log('[CRON] missing_punch_attendance completed:', result);
    } catch (error) {
        console.error('[CRON] missing_punch_attendance failed:', error);
    } finally {
        isRunning = false;
    }
}

cron.schedule(SCHEDULE, () => run('scheduled'), { timezone: 'Asia/Kolkata' });
console.log(`[CRON] Registered: missing_punch_attendance -> ${SCHEDULE} (Asia/Kolkata)`);

setTimeout(() => run('startup'), 20000);