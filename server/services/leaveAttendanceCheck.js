const formatDDMMYYYY = (dateStr) => {
  if (!dateStr) return "";
  const [y, m, d] = dateStr.split("-");
  return `${d}-${m}-${y}`;
};

const getTodayIST = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

/*
 * Returns an error message when the approved leave conflicts with attendance,
 * or null when it is safe to approve.
 * fromDate / toDate must be 'YYYY-MM-DD' strings.
 */
async function getLeaveAttendanceConflict(client, { empPrId, fromDate, toDate, isHalfDay }) {
  const { rows: emp } = await client.query(
    `SELECT TRIM(or_emp_id) AS emp_id
     FROM public.organizations
     WHERE pr_id = $1 AND or_is_active = TRUE
     ORDER BY or_id DESC
     LIMIT 1`,
    [empPrId]
  );

  if (!emp.length || !emp[0].emp_id) {
    return "Employee attendance ID not found.";
  }

  const today = getTodayIST();

  const { rows } = await client.query(
    `SELECT TO_CHAR(d, 'YYYY-MM-DD') AS leave_date,
            LOWER(TRIM(s.status_name)) AS status,
            da.punch_in IS NOT NULL AS has_punch
     FROM generate_series($2::date, LEAST($3::date, $4::date), INTERVAL '1 day') AS d
     LEFT JOIN public.daily_attendance da
       ON da.emp_id = TRIM($1)
      AND da.attendance_date = d::date
      AND da.is_current = TRUE
     LEFT JOIN public.attendence_status s ON s.id = da.status_id
     WHERE EXTRACT(DOW FROM d) <> 0
     ORDER BY d`,
    [emp[0].emp_id, fromDate, toDate, today]
  );

  for (const row of rows) {
    const date = formatDDMMYYYY(row.leave_date);

    if (row.leave_date < today) {
      if (row.status !== "absent" && row.status !== "half day") {
        return `Leave cannot be approved. Employee is not marked Absent or Half Day on ${date}.`;
      }
      if (row.status === "half day" && !isHalfDay) {
        return `${date} is a Half Day. Only a half-day leave can be approved.`;
      }
    } else if (!isHalfDay && row.has_punch) {
      return `Full-day leave cannot be approved. Employee is present today (${date}).`;
    }
  }

  return null;
}

module.exports = { getLeaveAttendanceConflict };