const { buildAttendanceQuery } = require("./attendance.core");

async function generateWeeklyAttendance(client) {
  const result = await client.query(
    buildAttendanceQuery({ table: "weekly_attendance" }),
  );

  return { touched: result.rowCount };
}

module.exports = { generateWeeklyAttendance };