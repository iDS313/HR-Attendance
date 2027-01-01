const { refreshHalfDayRecords } = require('../services/halfDayAttendanceService');
const { refreshAbsentRecords } = require("../services/absentAttendanceService");
const { refreshMissingPunchVisibility } = require("../services/missingPunchAttendanceService");
const { refreshLateEarlyRecords } = require('../services/lateEarlyAttendanceService');

const {
  loadSchedules,
} = require("../cron/scheduler.manager");

(async () => {
  try {
    console.log(
      "[CRON] Initializing scheduler..."
    );

    await loadSchedules();
    await refreshAbsentRecords();
    await refreshLateEarlyRecords();
    await refreshMissingPunchVisibility();
    await refreshHalfDayRecords();


    console.log(
      "[CRON] Scheduler initialized successfully"
    );
  } catch (error) {
    console.error(
      "[CRON] Scheduler initialization failed:",
      error
    );
  }
})();