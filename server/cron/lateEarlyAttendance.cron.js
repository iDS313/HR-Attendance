const cron = require('node-cron');
const { syncRecentLateEarlyAttendance } = require('../services/lateEarlyAttendanceService');

// Every day 09:45 AM IST
const SCHEDULE = '45 9 * * *';

let isRunning = false;

async function run(source) {
    if (isRunning) return;
    isRunning = true;
    try {
        console.log(`[CRON] late_early_attendance started (${source})`);
        const result = await syncRecentLateEarlyAttendance();
        console.log('[CRON] late_early_attendance completed:', result);
    } catch (error) {
        console.error('[CRON] late_early_attendance failed:', error);
    } finally {
        isRunning = false;
    }
}

cron.schedule(SCHEDULE, () => run('scheduled'), { timezone: 'Asia/Kolkata' });
console.log(`[CRON] Registered: late_early_attendance -> ${SCHEDULE} (Asia/Kolkata)`);

setTimeout(() => run('startup'), 25000);