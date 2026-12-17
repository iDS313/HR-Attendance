const cron = require('node-cron');
const { syncRecentHalfDayAttendance } = require('../services/halfDayAttendanceService');

// Every day 09:35 AM IST (5 min after absent job)
const SCHEDULE = '35 9 * * *';

let isRunning = false;

async function run(source) {
    if (isRunning) return;
    isRunning = true;
    try {
        console.log(`[CRON] half_day_attendance started (${source})`);
        const result = await syncRecentHalfDayAttendance();
        console.log('[CRON] half_day_attendance completed:', result);
    } catch (error) {
        console.error('[CRON] half_day_attendance failed:', error);
    } finally {
        isRunning = false;
    }
}

cron.schedule(SCHEDULE, () => run('scheduled'), { timezone: 'Asia/Kolkata' });
console.log(`[CRON] Registered: half_day_attendance -> ${SCHEDULE} (Asia/Kolkata)`);

// Also run once, 15 seconds after the server starts
setTimeout(() => run('startup'), 15000);