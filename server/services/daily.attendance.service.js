const sendEmail = require("../utils/mailer");
const { buildAttendanceQuery } = require("./attendance.core");

async function generateDailyAttendance(client) {
  const query = buildAttendanceQuery({
    table: "daily_attendance",
    notify: true,
  });

  const result = await client.query(query);

  // for (const row of result.rows) {
  //   if (!row.emp_email) continue;

  //   try {
  //     if (row.send_punch_in) {
  //       await sendEmail(
  //         row.emp_email,
  //         `Punch In Recorded - ${row.date_text}`,
  //         "punch_in",
  //         {
  //           name: row.emp_name,
  //           emp_id: row.emp_id,
  //           date: row.date_text,
  //           day: row.day_text,
  //           punch_in: row.punch_in_text,
  //         },
  //       );
  //     }

  //     if (row.send_punch_out) {
  //       await sendEmail(
  //         row.emp_email,
  //         `Punch Out Recorded - ${row.date_text}`,
  //         "punch_out",
  //         {
  //           name: row.emp_name,
  //           emp_id: row.emp_id,
  //           date: row.date_text,
  //           day: row.day_text,
  //           punch_in: row.punch_in_text,
  //           punch_out: row.punch_out_text,
  //           duration: row.duration_text,
  //         },
  //       );
  //     }
  //   } catch (err) {
  //     // one failed email must not stop the rest
  //     console.error(`Attendance email failed for ${row.emp_id}:`, err.message);
  //   }
  // }

  return { touched: result.rowCount };
}

module.exports = { generateDailyAttendance };