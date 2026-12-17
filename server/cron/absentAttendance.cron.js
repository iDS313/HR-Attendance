const cron = require('node-cron');
const { syncRecentAbsentAttendance } = require('../services/absentAttendanceService');

// Every day 09:30 AM IST
const SCHEDULE = '30 9 * * *';

let isRunning = false;

async function run(source) {
    if (isRunning) return;
    isRunning = true;
    try {
        console.log(`[CRON] absent_attendance started (${source})`);
        const result = await syncRecentAbsentAttendance();
        console.log('[CRON] absent_attendance completed:', result);
    } catch (error) {
        console.error('[CRON] absent_attendance failed:', error);
    } finally {
        isRunning = false;
    }
}

cron.schedule(SCHEDULE, () => run('scheduled'), { timezone: 'Asia/Kolkata' });
console.log(`[CRON] Registered: absent_attendance -> ${SCHEDULE} (Asia/Kolkata)`);

// Also run once, 10 seconds after the server starts
setTimeout(() => run('startup'), 10000);