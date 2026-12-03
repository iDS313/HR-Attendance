const { buildAttendanceQuery } = require("./attendance.core");

async function generateMonthlyAttendance(client) {
  const result = await client.query(
    buildAttendanceQuery({ table: "monthly_attendance" }),
  );

  return { touched: result.rowCount };
}

module.exports = { generateMonthlyAttendance };