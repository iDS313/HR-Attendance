const express = require("express");
const router = express.Router();
const controller = require("../controllers/attendance.controller");
const auth = require("../middlewares/authMiddleware");
const { addEmployController } = require("../controllers/attendance.controller");
const { isAdmin } = require("../middlewares/roleMiddleware");
const { db } = require("../db/SequelizeDB");
const uploadProfileImage = require("../middlewares/uploadProfileImage");
const {
  updateEmployController,
} = require("../controllers/attendance.controller");

// Admin

router.get("/sync", controller.syncAttendance);

// Today All Employ Attendance
router.get("/today", auth, isAdmin, controller.getTodayOrganizationAttendance);

// Add Employ by Admin

router.post(
  "/add-employee",
  uploadProfileImage.single("profile"),
  addEmployController,
);
router.put("/employee/:id", updateEmployController);

// Admin Attendance
router.get("/history", auth, isAdmin, controller.getAdminMyAttendance);

// Admin Activity logs
router.get("/activity-log", auth, isAdmin, controller.getActivityLog);

router.get(
  "/activity-log/exports",
  auth,
  isAdmin,
  controller.exportActivityLog,
);
// New API for all employees
router.get(
  "/today/all",
  auth,
  isAdmin,
  controller.getTodayOrganizationAttendanceAll,
);

// Express route example
router.patch("/:emp_id/status", auth, isAdmin, async (req, res) => {
  const { emp_id } = req.params;
  const { is_active } = req.body;

  try {
    await db.query("UPDATE users SET is_active = $1 WHERE emp_id = $2", [
      is_active,
      emp_id,
    ]);
    res.status(200).send({ message: "Status updated successfully" });
  } catch (error) {
    res.status(500).send({ error: "Failed to update status" });
  }
});

router.get("/all-attendance", auth, async (req, res) => {
  try {
    let { month, year } = req.query;

    /*
     * =========================================================
     * CURRENT DATE
     * =========================================================
     */
    const today = new Date();

    const filterMonth = parseInt(month, 10) || today.getMonth() + 1;

    const filterYear = parseInt(year, 10) || today.getFullYear();

    /*
     * =========================================================
     * VALIDATE MONTH
     * =========================================================
     */
    if (filterMonth < 1 || filterMonth > 12) {
      return res.status(400).json({
        success: false,
        message: "Invalid month. Month must be between 1 and 12.",
      });
    }

    /*
     * =========================================================
     * MONTH DATE RANGE
     * =========================================================
     */

    const fromDate = `${filterYear}-${String(filterMonth).padStart(2, "0")}-01`;

    const nextMonth = filterMonth === 12 ? 1 : filterMonth + 1;

    const nextMonthYear = filterMonth === 12 ? filterYear + 1 : filterYear;

    const toDate = `${nextMonthYear}-${String(nextMonth).padStart(2, "0")}-01`;

    const values = [fromDate, toDate];

    console.log("Attendance Date Range:", {
      fromDate,
      toDate,
      filterMonth,
      filterYear,
    });

    /*
     * =========================================================
     * MONTHLY ATTENDANCE QUERY
     * =========================================================
     */
    const query = `
      WITH calendar AS
      (
        SELECT
          generate_series(
            $1::DATE,
            ($2::DATE - INTERVAL '1 day'),
            INTERVAL '1 day'
          )::DATE AS date_only
      ),

      employees AS
      (
        SELECT DISTINCT

          TRIM(o.or_emp_id) AS emp_id,

          COALESCE(
            NULLIF(
              TRIM(p.pr_first_name),
              ''
            ),

            NULLIF(
              TRIM(
                CONCAT_WS(
                  ' ',
                  p.pr_first_name,
                  p.pr_last_name
                )
              ),
              ''
            ),

            '-'
          ) AS name,

          COALESCE(
            dm."DepartmentName",
            '-'
          ) AS department,

          COALESCE(
            o.or_is_active,
            FALSE
          ) AS is_active

        FROM public.organizations o

        INNER JOIN public.personal p
          ON p.pr_id = o.pr_id

        LEFT JOIN public.department_master dm
          ON dm."DepartmentId" =
             o.or_department_id

        WHERE
          o.or_emp_id IS NOT NULL

          AND TRIM(o.or_emp_id) <> ''

          AND COALESCE(
            o.or_is_active,
            FALSE
          ) = TRUE

        ORDER BY
          TRIM(o.or_emp_id)
      )

      SELECT

        e.emp_id,
        e.name,
        e.department,
        e.is_active,

        c.date_only,

        TO_CHAR(
          c.date_only,
          'YYYY-MM-DD'
        ) AS date,

        EXTRACT(
          ISODOW FROM c.date_only
        )::INTEGER AS day_of_week,

        /*
         * Is this date in the future relative to "today" in IST?
         * Computed in SQL, from IST "today", so it's consistent
         * regardless of server timezone.
         */
        (
          c.date_only >
          (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
        ) AS is_future,

        ma.id AS attendance_id,
        ma.attendance_date,
        ma.punch_in AS first_in,
        ma.punch_out AS last_out,

        COALESCE(
          ROUND(
            EXTRACT(
              EPOCH FROM ma.total_hours
            ) / 3600.0,
            2
          ),
          0.00
        ) AS hours_worked,

        ma.status_id,
        ma.is_late_arrived,

        /*
         * Row versioning: regularization info of the current version
         */
        ma.is_regularized,
        ma.regularization_id,

        ast.status_name AS status,

        /*
         * SHIFT (stored on the attendance row for that date)
         */
        ma.shift_id,
        sm.sm_shift_code                      AS shift_code,
        sm.sm_shift_name                      AS shift_name,
        TO_CHAR(sm.sm_start_time, 'HH24:MI')  AS shift_start_time,
        TO_CHAR(sm.sm_end_time,   'HH24:MI')  AS shift_end_time,
        sm.sm_expected_hours                  AS shift_expected_hours,
        sm.sm_half_day_hours                  AS shift_half_day_hours,
        sm.sm_grace_in_minutes                AS shift_grace_in_minutes,
        sm.sm_grace_out_minutes               AS shift_grace_out_minutes,
        sm.sm_is_overnight                    AS shift_is_overnight

      FROM employees e

      CROSS JOIN calendar c

      LEFT JOIN public.monthly_attendance ma

        ON TRIM(
          ma.emp_id
        ) = TRIM(
          e.emp_id
        )

        AND ma.attendance_date =
            c.date_only

        /* row versioning: current version only */
        AND ma.is_current = TRUE

      LEFT JOIN public.attendence_status ast

        ON ast.id =
           ma.status_id

        AND COALESCE(
          ast.is_active,
          TRUE
        ) = TRUE

      /*
       * Shift assigned for that date
       */
      LEFT JOIN public.shift_master sm
        ON sm.sm_shift_id = ma.shift_id

      ORDER BY
        c.date_only,
        e.emp_id;
    `;

    /*
     * =========================================================
     * EXECUTE QUERY
     * =========================================================
     */
    const { rows } = await db.query(query, values);

    /*
     * =========================================================
     * GROUP BY EMPLOYEE
     * =========================================================
     */
    const employeeMap = {};

    rows.forEach((row) => {
      if (!employeeMap[row.emp_id]) {
        employeeMap[row.emp_id] = {
          emp_id: row.emp_id,

          name: row.name,

          department: row.department,

          is_active: row.is_active,

          attendance: [],
        };
      }

      employeeMap[row.emp_id].attendance.push({
        date: row.date,

        day_of_week: row.day_of_week,

        is_future: row.is_future === true,

        first_in: row.first_in,

        last_out: row.last_out,

        hours_worked: row.hours_worked,

        status_id: row.status_id,

        status: row.status,

        is_late_arrived: row.is_late_arrived === true,

        // row versioning
        is_regularized: row.is_regularized === true,

        regularization_id: row.regularization_id || null,

        // shift
        shift_id: row.shift_id || null,

        shift: row.shift_id
          ? {
              shift_id: row.shift_id,
              code: row.shift_code,
              name: row.shift_name,
              start_time: row.shift_start_time,
              end_time: row.shift_end_time,
              expected_hours: Number(row.shift_expected_hours),
              half_day_hours: Number(row.shift_half_day_hours),
              grace_in_minutes: row.shift_grace_in_minutes,
              grace_out_minutes: row.shift_grace_out_minutes,
              is_overnight: row.shift_is_overnight,
            }
          : null,
      });
    });

    /*
     * =========================================================
     * PER-EMPLOYEE SUMMARY
     * =========================================================
     *
     * Rules:
     *
     * - Future dates (is_future === true) are SKIPPED entirely
     *   from every count — they don't count as absent, present,
     *   or anything else, since that data doesn't exist yet.
     *
     * - "Present" AND "Working" both count as present_days.
     *   "Working" means punched in with no punch_out yet, which
     *   in practice only ever appears on today's row (an
     *   in-progress day) — treated as present, not left uncounted.
     *
     * - absent_days counts ONLY "Absent" status, and only for
     *   past/today dates. Holiday and Weekly Off both resolve to
     *   the "Holiday" status upstream, and Leave resolves to its
     *   own "Leave" status — neither is "Absent", so both are
     *   naturally excluded without extra filtering.
     *
     * - leave_days counts "Leave" status days.
     * - holiday_days counts "Holiday" status days (declared
     *   holidays + weekly-offs, since they share one status).
     * - late_mark_days counts is_late_arrived === true days.
     *
     * SATURDAY HALF-DAY PAIRING (unchanged from before):
     * two Half Day Saturdays => 1 present day; unpaired
     * Saturday half day or any non-Saturday half day => 0.5
     * present day.
     * =========================================================
     */
    function summarizeAttendance(attendanceList) {
      let presentDays = 0;
      let absentDays = 0;
      let leaveDays = 0;
      let holidayDays = 0;
      let weeklyOffDays = 0; // ← new
      let lateMarkDays = 0;
      let halfDayCount = 0;
      let saturdayHalfDayCount = 0;

      for (const day of attendanceList) {
        if (day.is_future) {
          continue;
        }

        const statusLower = (day.status || "").toLowerCase().trim();

        if (day.is_late_arrived) {
          lateMarkDays += 1;
        }

        if (statusLower === "present" || statusLower === "working") {
          presentDays += 1;
        } else if (statusLower === "absent") {
          absentDays += 1;
        } else if (statusLower === "leave") {
          leaveDays += 1;
        } else if (statusLower === "holiday") {
          holidayDays += 1;
        } else if (statusLower === "weekly off") {
          // ← new
          weeklyOffDays += 1;
        } else if (statusLower === "half day") {
          halfDayCount += 1;

          if (day.day_of_week === 6) {
            saturdayHalfDayCount += 1;
          }
        }
      }

      const saturdayPairedDays = Math.floor(saturdayHalfDayCount / 2);
      const saturdayLeftover = saturdayHalfDayCount % 2;

      presentDays += saturdayPairedDays;

      const nonSaturdayHalfDays = halfDayCount - saturdayHalfDayCount;
      const fractionalHalfDays = nonSaturdayHalfDays + saturdayLeftover;

      const presentDaysTotal = presentDays + fractionalHalfDays * 0.5;

      return {
        present_days: Number(presentDaysTotal.toFixed(2)),
        absent_days: absentDays,
        leave_days: leaveDays,
        holiday_days: holidayDays,
        weekly_off_days: weeklyOffDays, // ← new
        late_mark_days: lateMarkDays,
        half_day_count: halfDayCount,
        saturday_half_day_pairs_applied: saturdayPairedDays,
      };
    }

    Object.values(employeeMap).forEach((employee) => {
      employee.summary = summarizeAttendance(employee.attendance);
    });

    const attendance = Object.values(employeeMap);

    /*
     * =========================================================
     * RESPONSE
     * =========================================================
     */
    return res.status(200).json({
      success: true,

      month: filterMonth,

      year: filterYear,

      total_records: attendance.length,

      attendance,
    });
  } catch (error) {
    console.error("All Attendance Report Error:", error);

    return res.status(500).json({
      success: false,

      message: "Internal Server Error",
    });
  }
});

router.get("/weekly-attendance", auth, isAdmin, async (req, res) => {
  try {
    const { search, page = 1, limit = 10, weekStart, weekEnd, date } = req.query;

    const pageInt = Math.max(parseInt(page, 10) || 1, 1);
    const limitInt = Math.max(parseInt(limit, 10) || 10, 1);
    const offset = (pageInt - 1) * limitInt;
    const statusId = parseInt(req.query.status_id, 10) || null;

    const searchTerm = search && search.trim() ? search.trim() : null;

    // =========================================================
    // DATE HELPERS
    // =========================================================
    // =========================================================
    // DATE HELPERS
    // =========================================================

    const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
    const WEEK_SPAN_DAYS = 7;
    const MAX_RANGE_DAYS = 31;

    const isValidYmd = (value) => {
      if (!DATE_REGEX.test(value)) return false;

      const d = new Date(`${value}T00:00:00Z`);

      return (
        !isNaN(d.getTime()) &&
        d.toISOString().slice(0, 10) === value
      );
    };

    // Add or subtract days without timezone shift.
    const shiftYmd = (value, days) => {
      const d = new Date(`${value}T00:00:00Z`);

      d.setUTCDate(d.getUTCDate() + days);

      return d.toISOString().slice(0, 10);
    };

    // =========================================================
    // TODAY (IST)
    // =========================================================
    // =========================================================
    // TODAY (IST)
    // =========================================================

    const { rows: todayRows } = await db.query(`
      SELECT TO_CHAR(
        (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE,
        'YYYY-MM-DD'
      ) AS today
    `);

    const istToday = todayRows[0].today;

    // =========================================================
    // RESOLVE DATE RANGE
    // Priority: weekStart + weekEnd > date > last 7 days
    // =========================================================
    // =========================================================
    // RESOLVE DATE RANGE
    // Priority: weekStart + weekEnd > date > last 7 days
    // =========================================================

    let fromDate;
    let today;

    if (weekStart || weekEnd) {
      if (!weekStart || !weekEnd) {
        return res.status(400).json({
          success: false,
          message:
            "Both weekStart and weekEnd are required together",
        });
      }

      if (!isValidYmd(weekStart) || !isValidYmd(weekEnd)) {
        return res.status(400).json({
          success: false,
          message:
            "weekStart and weekEnd must be valid YYYY-MM-DD dates",
        });
      }

      if (weekStart > weekEnd) {
        return res.status(400).json({
          success: false,
          message:
            "weekStart must be before or equal to weekEnd",
        });
      }

      const MAX_RANGE_DAYS = 31;

      const rangeDays =
        Math.round(
          (
            new Date(`${weekEnd}T00:00:00Z`) -
            new Date(`${weekStart}T00:00:00Z`)
          ) /
            (1000 * 60 * 60 * 24),
          (new Date(`${weekEnd}T00:00:00Z`) -
            new Date(`${weekStart}T00:00:00Z`)) /
            (1000 * 60 * 60 * 24),
        ) + 1;

      if (rangeDays > MAX_RANGE_DAYS) {
        return res.status(400).json({
          success: false,
          message: `Date range cannot exceed ${MAX_RANGE_DAYS} days`,
        });
      }

      fromDate = weekStart;
      today = weekEnd;
    } else if (date) {
      if (!isValidYmd(date)) {
        return res.status(400).json({
          success: false,
          message: "Invalid date. Use YYYY-MM-DD.",
        });
      }

      if (date > istToday) {
        return res.status(400).json({
          success: false,
          message: "Attendance cannot be viewed for a future date.",
        });
      }

      today = date;

      fromDate = shiftYmd(
        date,
        -(WEEK_SPAN_DAYS - 1),
      );
    } else {
      today = istToday;

      fromDate = shiftYmd(
        istToday,
        -(WEEK_SPAN_DAYS - 1),
      );
    }

    // =========================================================
    // COUNT ACTIVE EMPLOYEES
    // =========================================================

    const countQuery = `
      SELECT COUNT(DISTINCT o.or_id) AS total

      FROM public.organizations o

      INNER JOIN public.personal p
        ON p.pr_id = o.pr_id

      WHERE o.or_emp_id IS NOT NULL
        AND TRIM(o.or_emp_id) <> ''

        AND COALESCE(
          o.or_is_active,
          FALSE
        ) = TRUE
    `;

    const countResult = await db.query(countQuery);

    const totalItems = parseInt(
      countResult.rows[0].total,
      10,
    );

    // =========================================================
    // ATTENDANCE SUMMARY FOR SELECTED END DATE
    // =========================================================

    // =========================================================
    // SHARED CTEs
    // $1 fromDate  $2 today  $3 istToday
    // $4 searchTerm  $5 search pattern  $6 statusId
    // =========================================================

    const absentIdSql = `(SELECT id FROM public.attendence_status WHERE status_name = 'Absent' LIMIT 1)`;

    const baseParams = [
      fromDate,
      today,
      istToday,
      searchTerm,
      searchTerm ? `%${searchTerm}%` : null,
      statusId,
    ];

    const baseCtes = `
      WITH calendar AS (
        SELECT generate_series($1::DATE, $2::DATE, INTERVAL '1 day')::DATE AS date_only
      ),

      active_employees AS (
        SELECT DISTINCT ON (TRIM(o.or_emp_id))
          TRIM(o.or_emp_id) AS emp_id,
          p.pr_id,
          COALESCE(
            NULLIF(TRIM(p.pr_first_name), ''),
            NULLIF(TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)), ''),
            '-'
          ) AS name
        FROM public.organizations o
        INNER JOIN public.personal p ON p.pr_id = o.pr_id
        WHERE o.or_emp_id IS NOT NULL
          AND TRIM(o.or_emp_id) <> ''
          AND COALESCE(o.or_is_active, FALSE) = TRUE
          AND (
            $4::TEXT IS NULL
            OR TRIM(o.or_emp_id) ILIKE $5
            OR TRIM(p.pr_first_name) ILIKE $5
            OR TRIM(p.pr_last_name) ILIKE $5
            OR CONCAT_WS(' ', TRIM(p.pr_first_name), TRIM(p.pr_last_name)) ILIKE $5
            OR o.or_official_email ILIKE $5
          )
        ORDER BY TRIM(o.or_emp_id)
      ),

      /* One row per employee per day.
         Future days: NULL. Past days with no row: Absent. */
      day_status AS (
        SELECT
          ae.emp_id,
          c.date_only,
          CASE
            WHEN c.date_only > $3::DATE THEN NULL
            ELSE COALESCE(wa.status_id, ${absentIdSql})
          END AS status_id
        FROM active_employees ae
        CROSS JOIN calendar c
        LEFT JOIN public.weekly_attendance wa
          ON TRIM(wa.emp_id) = ae.emp_id
          AND wa.attendance_date = c.date_only
          AND wa.is_current = TRUE
      )
    `;

    // Employees with at least one day in the range matching the status filter
    const employeeCtes = `
      ${baseCtes},

      filtered_employees AS (
        SELECT ae.*
        FROM active_employees ae
        WHERE $6::INT IS NULL
          OR EXISTS (
            SELECT 1
            FROM day_status ds
            WHERE ds.emp_id = ae.emp_id
              AND ds.status_id = $6::INT
          )
      )
    `;

    // =========================================================
    // COUNTS
    // =========================================================

    const { rows: countRows } = await db.query(
      `${employeeCtes} SELECT COUNT(*)::INT AS total FROM filtered_employees`,
      baseParams,
    );
    const totalItems = countRows[0].total;

    // All Statuses pill: ignores the status filter
    const { rows: allRows } = await db.query(
      `${baseCtes} SELECT COUNT(*)::INT AS total FROM active_employees`,
      baseParams.slice(0, 5),
    );
    const totalCount = allRows[0].total;

    // Per-status counts: ignore the status filter
    const { rows: statusCountRows } = await db.query(
      `
      ${baseCtes}
      SELECT ds.status_id, COUNT(DISTINCT ds.emp_id)::INT AS total
      FROM day_status ds
      WHERE ds.status_id IS NOT NULL
      GROUP BY ds.status_id
      `,
      baseParams.slice(0, 5),
    );

    const countById = new Map(
      statusCountRows.map((r) => [Number(r.status_id), r.total]),
    );

    const { rows: statusRows } = await db.query(`
      SELECT id, status_name, background_color, font_color
      FROM public.attendence_status
      WHERE COALESCE(is_active, TRUE) = TRUE
      ORDER BY id ASC
    `);

    const statuses = statusRows.map((s) => ({
      id: s.id,
      label: s.status_name,
      backgroundColor: s.background_color || "#E2E8F0",
      fontColor: s.font_color || "#0F172A",
      count: countById.get(Number(s.id)) || 0,
    }));

    // =========================================================
    // TODAY SUMMARY (for the end date, unfiltered)
    // =========================================================

    const { rows: summaryRows } = await db.query(
      `
      WITH active_employees AS (
        SELECT DISTINCT TRIM(o.or_emp_id) AS emp_id
        FROM public.organizations o
        INNER JOIN public.personal p ON p.pr_id = o.pr_id
        WHERE o.or_emp_id IS NOT NULL
          AND TRIM(o.or_emp_id) <> ''
          AND COALESCE(o.or_is_active, FALSE) = TRUE
      ),
      today_attendance AS (
        SELECT DISTINCT
          TRIM(wa.emp_id) AS emp_id,
          wa.punch_in,
          wa.punch_out
        FROM public.weekly_attendance wa
        WHERE wa.attendance_date = $1::DATE
          AND wa.is_current = TRUE
          AND wa.is_current = TRUE
      )
      SELECT
        COUNT(a.emp_id) AS total_employees,

        COUNT(
          CASE
            WHEN ta.punch_in IS NOT NULL
            THEN 1
          END
        ) AS present,

        COUNT(
          CASE
            WHEN ta.punch_in IS NOT NULL
              AND ta.punch_out IS NULL
            THEN 1
          END
        ) AS working,

        COUNT(
          CASE
            WHEN ta.punch_in IS NULL
            THEN 1
          END
        ) AS absent

        COUNT(CASE WHEN ta.punch_in IS NOT NULL THEN 1 END) AS present,
        COUNT(CASE WHEN ta.punch_in IS NOT NULL AND ta.punch_out IS NULL THEN 1 END) AS working,
        COUNT(CASE WHEN ta.punch_in IS NULL THEN 1 END) AS absent
      FROM active_employees a

      LEFT JOIN today_attendance ta
        ON ta.emp_id = a.emp_id;
    `;

    const todayAttendanceResult = await db.query(
      todayAttendanceQuery,
      [today],
    );
      LEFT JOIN today_attendance ta ON ta.emp_id = a.emp_id
      `,
      [today],
    );

    const todaySummary = {
      totalEmployees: parseInt(
        todayAttendanceResult.rows[0].total_employees,
        10,
      ),

      present: parseInt(
        todayAttendanceResult.rows[0].present,
        10,
      ),

      working: parseInt(
        todayAttendanceResult.rows[0].working,
        10,
      ),

      absent: parseInt(
        todayAttendanceResult.rows[0].absent,
        10,
      ),
      totalEmployees: parseInt(summaryRows[0].total_employees, 10),
      present: parseInt(summaryRows[0].present, 10),
      working: parseInt(summaryRows[0].working, 10),
      absent: parseInt(summaryRows[0].absent, 10),
    };

    // =========================================================
    // WEEKLY ATTENDANCE QUERY
    // =========================================================

    const query = `
      WITH calendar AS (
        SELECT
          generate_series(
            $1::DATE,
            $2::DATE,
            INTERVAL '1 day'
          )::DATE AS date_only
      ),

      employees AS (
        SELECT DISTINCT

          TRIM(o.or_emp_id) AS emp_id,

          COALESCE(
            NULLIF(
              TRIM(p.pr_first_name),
              ''
            ),

            NULLIF(
              TRIM(
                CONCAT_WS(
                  ' ',
                  p.pr_first_name,
                  p.pr_last_name
                )
              ),
              ''
            ),

            '-'
          ) AS name,

          'employee' AS role,

          COALESCE(
            o.or_is_active,
            FALSE
          ) AS is_active,

          ui.Ui_ImagePath AS profile_image

        FROM public.organizations o

        INNER JOIN public.personal p
          ON p.pr_id = o.pr_id

        LEFT JOIN public.User_Image ui
          ON ui.pr_id = p.pr_id

        WHERE o.or_emp_id IS NOT NULL
          AND TRIM(o.or_emp_id) <> ''

          AND COALESCE(
            o.or_is_active,
            FALSE
          ) = TRUE

        ORDER BY
          TRIM(o.or_emp_id)

        OFFSET $3
        LIMIT $4
      )

      SELECT

        c.date_only,

        TO_CHAR(
          c.date_only,
          'YYYY-MM-DD'
        ) AS date,

        e.emp_id,
        e.name,
        e.role,
        e.is_active,
        e.profile_image,

        wa.id AS attendance_id,
        wa.attendance_date,
    // =========================================================
    // PAGE OF EMPLOYEES + THEIR DAYS (with shift)
    // =========================================================

    const { rows } = await db.query(
      `
      ${employeeCtes},

      page_employees AS (
        SELECT fe.*
        FROM filtered_employees fe
        ORDER BY fe.emp_id
        OFFSET $8
        LIMIT $7
      )

      SELECT
        TO_CHAR(c.date_only, 'YYYY-MM-DD') AS date,

        pe.emp_id,
        pe.name,
        'employee' AS role,
        ui.ui_imagepath AS profile_image,

        wa.punch_in,
        wa.punch_out,

        -- Raw seconds
        COALESCE(
          EXTRACT(
            EPOCH FROM wa.total_hours
          ),
          0
        )::BIGINT AS total_seconds,

        -- Total working hours
        CASE
          WHEN wa.total_hours IS NULL THEN
            '00:00'

          ELSE
            LPAD(
              FLOOR(
                EXTRACT(
                  EPOCH FROM wa.total_hours
                ) / 3600
              )::TEXT,
              2,
              '0'
            )
            || ':' ||
            LPAD(
              FLOOR(
                MOD(
                  EXTRACT(
                    EPOCH FROM wa.total_hours
                  ),
                  3600
                ) / 60
              )::TEXT,
              2,
              '0'
            )
        END AS total_hours,

        -- Expected hours
        CASE
          WHEN wa.expected_hours IS NULL THEN
            '09:00'

          ELSE
            LPAD(
              FLOOR(
                EXTRACT(
                  EPOCH FROM wa.expected_hours
                ) / 3600
              )::TEXT,
              2,
              '0'
            )
            || ':' ||
            LPAD(
              FLOOR(
                MOD(
                  EXTRACT(
                    EPOCH FROM wa.expected_hours
                  ),
                  3600
                ) / 60
              )::TEXT,
              2,
              '0'
            )
        END AS expected_hours,
        COALESCE(EXTRACT(EPOCH FROM wa.total_hours), 0)::BIGINT AS total_seconds,
        EXTRACT(EPOCH FROM wa.expected_hours)::BIGINT AS expected_seconds,

        wa.late_arrival,
        wa.is_late_arrived,
        wa.early_go,
        wa.is_early_gone,

        -- Regularization info
        wa.is_regularized,
        wa.regularization_id,

        -- Attendance status
        wa.status_id,

        ast.status_name AS status,
        CASE
          WHEN c.date_only > $3::DATE THEN NULL
          ELSE COALESCE(wa.status_id, ${absentIdSql})
        END AS status_id,

        -- Status colors
        COALESCE(
          NULLIF(
            TRIM(ast.background_color),
            ''
          ),
          '#94A3B8'
        ) AS background_color,

        COALESCE(
          NULLIF(
            TRIM(ast.font_color),
            ''
          ),
          '#FFFFFF'
        ) AS font_color,
        CASE
          WHEN c.date_only > $3::DATE THEN NULL
          ELSE ast.status_name
        END AS status,

        COALESCE(NULLIF(TRIM(ast.background_color), ''), '#94A3B8') AS background_color,
        COALESCE(NULLIF(TRIM(ast.font_color), ''), '#FFFFFF') AS font_color,

        -- SHIFT DETAILS
        wa.shift_id,

        sm.sm_shift_code AS shift_code,

        sm.sm_shift_name AS shift_name,

        TO_CHAR(
          sm.sm_start_time,
          'HH24:MI'
        ) AS shift_start_time,

        TO_CHAR(
          sm.sm_end_time,
          'HH24:MI'
        ) AS shift_end_time,

        sm.sm_expected_hours AS shift_expected_hours,

        sm.sm_half_day_hours AS shift_half_day_hours,

        sm.sm_grace_in_minutes AS shift_grace_in_minutes,

        sm.sm_grace_out_minutes AS shift_grace_out_minutes,

        sm.sm_is_overnight AS shift_is_overnight

      FROM page_employees pe

      CROSS JOIN calendar c

      LEFT JOIN LATERAL (
        SELECT ui.ui_imagepath
        FROM public.User_Image ui
        WHERE ui.pr_id = pe.pr_id
        ORDER BY ui.ui_id DESC
        LIMIT 1
      ) ui ON TRUE

      LEFT JOIN public.weekly_attendance wa
        ON TRIM(wa.emp_id) = pe.emp_id
        AND wa.attendance_date = c.date_only

        AND wa.is_current = TRUE

      LEFT JOIN public.attendence_status ast
        ON ast.id = COALESCE(wa.status_id, ${absentIdSql})
        AND c.date_only <= $3::DATE
        AND COALESCE(ast.is_active, TRUE) = TRUE

      LEFT JOIN public.shift_master sm
        ON sm.sm_shift_id = wa.shift_id

      WHERE
      (
        $5::TEXT IS NULL

        OR

        (
          $6::BOOLEAN = FALSE

          AND
          (
            e.emp_id ILIKE $7

            OR

            e.name ILIKE $7
          )
        )

        OR

        (
          $6::BOOLEAN = TRUE

          AND
          (
            COALESCE(
              TO_CHAR(
                wa.punch_in,
                'HH12:MI AM'
              ),
              ''
            ) ILIKE $8

            OR

            COALESCE(
              TO_CHAR(
                wa.punch_out,
                'HH12:MI AM'
              ),
              ''
            ) ILIKE $8
          )
        )
      )

      ORDER BY
        c.date_only DESC,
        e.emp_id;
    `;

    const searchLike = searchTerm
      ? `%${searchTerm}%`
      : null;

    const timeSearch = isTimeSearch
      ? `%${searchTerm}%`
      : "%";

    const { rows } = await db.query(query, [
      fromDate,
      today,
      offset,
      limitInt,
      searchTerm,
      isTimeSearch,
      searchLike,
      timeSearch,
    ]);

    console.log(
      "Weekly attendance rows fetched:",
      rows.length,
    );

    // =========================================================
    // FORMAT HELPER
    // =========================================================
      ORDER BY c.date_only DESC, pe.emp_id
      `,
      [...baseParams, limitInt, offset],
    );

    // =========================================================
    // FORMAT HELPERS
    // =========================================================

    function formatSecondsToHHMM(totalSeconds) {
      const safeSeconds = Number(totalSeconds) || 0;

      const hours = Math.floor(safeSeconds / 3600);

      const minutes = Math.floor(
        (safeSeconds % 3600) / 60,
      );

      return `${String(hours).padStart(
        2,
        "0",
      )}:${String(minutes).padStart(2, "0")}`;
    }

    // =========================================================
    // BUILD SHIFT OBJECT
    // SAME STRUCTURE AS getTodayOrganizationAttendance
    // =========================================================

    const formatSeconds = (seconds) => {
      const s = Number(seconds) || 0;
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    };

    const formatClock = (value) =>
      value
        ? new Date(value).toLocaleTimeString("en-IN", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
            timeZone: "Asia/Kolkata",
          })
        : "-";

    const buildShift = (row) =>
      row.shift_id
        ? {
            shift_id: row.shift_id,

            code: row.shift_code,

            name: row.shift_name,

            start_time: row.shift_start_time,

            end_time: row.shift_end_time,

            expected_hours: Number(
              row.shift_expected_hours,
            ),

            half_day_hours: Number(
              row.shift_half_day_hours,
            ),

            grace_in_minutes:
              row.shift_grace_in_minutes,

            grace_out_minutes:
              row.shift_grace_out_minutes,

            is_overnight:
              row.shift_is_overnight,
          }
        : null;

    // =========================================================
    // FORMAT ROWS
    // =========================================================

    const formattedRows = rows.map((row) => {
      const punchIn = row.punch_in
        ? new Date(row.punch_in).toLocaleTimeString(
            "en-IN",
            {
              hour: "2-digit",
              minute: "2-digit",
              hour12: true,
            },
          )
        : "-";

      const punchOut = row.punch_out
        ? new Date(row.punch_out).toLocaleTimeString(
            "en-IN",
            {
              hour: "2-digit",
              minute: "2-digit",
              hour12: true,
            },
          )
        : "-";

      return {
        date: row.date,

        emp_id: row.emp_id,

    // =========================================================
    // GROUP BY DATE + TOTALS
    // =========================================================

    const dayGroups = new Map();
    const totalsMap = new Map();
    let grandTotalSeconds = 0;

    rows.forEach((row) => {
      const seconds = Number(row.total_seconds) || 0;

      totalsMap.set(row.emp_id, (totalsMap.get(row.emp_id) || 0) + seconds);
      grandTotalSeconds += seconds;

      if (!dayGroups.has(row.date)) {
        dayGroups.set(row.date, { date: row.date, employees: [] });
      }

      dayGroups.get(row.date).employees.push({
        emp_id: row.emp_id,
        name: row.name,
        role: row.role,
        first_in: formatClock(row.punch_in),
        last_out: formatClock(row.punch_out),
        total_hours: formatSeconds(seconds),
        expected_hours:
          row.expected_seconds !== null
            ? formatSeconds(row.expected_seconds)
            : "09:00",
        late_arrival: row.late_arrival,
        is_late_arrived: row.is_late_arrived,
        early_go: row.early_go,
        is_early_gone: row.is_early_gone,

        // Regularization info
        is_regularized: row.is_regularized,
        regularization_id: row.regularization_id,
        status_id: row.status_id,
        status: row.status,

        // Shift
        shift_id: row.shift_id || null,
        shift: buildShift(row),

        // Colors
        background_color:
          row.background_color || "#94A3B8",

        font_color:
          row.font_color || "#FFFFFF",

        profile_image:
          row.profile_image || "-",
      };
    });

    // =========================================================
    // GROUP BY DATE
    // =========================================================

    const grouped = {};

    formattedRows.forEach((row) => {
      if (!grouped[row.date]) {
        grouped[row.date] = {
          date: row.date,
          employees: [],
        };
      }

      grouped[row.date].employees.push({
        emp_id: row.emp_id,

        name: row.name,

        role: row.role,

        first_in: row.first_in,

        last_out: row.last_out,

        total_hours: row.total_hours,

        expected_hours: row.expected_hours,

        late_arrival: row.late_arrival,

        is_late_arrived: row.is_late_arrived,

        early_go: row.early_go,

        is_early_gone: row.is_early_gone,

        // Regularization
        is_regularized: row.is_regularized,

        regularization_id: row.regularization_id,

        status_id: row.status_id,

        status: row.status,

        // Shift details
        shift_id: row.shift_id,

        shift: row.shift,

        // Colors
        background_color: row.background_color,

        font_color: row.font_color,

        profile_image:
          row.profile_image || "-",
        background_color: row.background_color || "#94A3B8",
        font_color: row.font_color || "#FFFFFF",
        profile_image: row.profile_image || "-",
      });
    });

    // =========================================================
    // SORT GROUPED DATA BY DATE
    // =========================================================

    const result = Object.values(grouped).sort(
      (a, b) => new Date(b.date) - new Date(a.date),
    );

    // =========================================================
    // TOTAL HOURS WITHIN DATE RANGE
    // =========================================================

    const employeeTotalsMap = {};

    formattedRows.forEach((row) => {
      if (!employeeTotalsMap[row.emp_id]) {
        employeeTotalsMap[row.emp_id] = {
          emp_id: row.emp_id,
          name: row.name,
          total_seconds: 0,
        };
      }

      employeeTotalsMap[row.emp_id].total_seconds +=
        row.total_seconds;
    });

    const employeeTotals = Object.values(
      employeeTotalsMap,
    ).map((e) => ({
      emp_id: e.emp_id,

      name: e.name,

      total_hours: formatSecondsToHHMM(
        e.total_seconds,
      ),
    const employeeTotals = [...totalsMap].map(([emp_id, seconds]) => ({
      emp_id,
      total_hours: formatSeconds(seconds),
    }));

    // =========================================================
    // GRAND TOTAL HOURS
    // =========================================================

    const grandTotalSeconds = formattedRows.reduce(
      (sum, row) => sum + row.total_seconds,
      0,
    );

    // =========================================================
    // RESPONSE
    // =========================================================
    // =========================================================
    // RESPONSE
    // =========================================================

    return res.status(200).json({
      success: true,
      message: "Weekly attendance fetched successfully",
      data: [...dayGroups.values()].sort(
        (a, b) => new Date(b.date) - new Date(a.date),
      ),

      data: result,

      // Pagination
      totalItems,
      totalPages: Math.max(1, Math.ceil(totalItems / limitInt)),
      page: pageInt,
      limit: limitInt,

      totalCount,
      statuses,

      weekStart: fromDate,
      weekEnd: today,

      // Totals
      employeeTotals,
      grandTotalHours: formatSeconds(grandTotalSeconds),

      grandTotalHours: formatSecondsToHHMM(
        grandTotalSeconds,
      ),

      // Summary
      todaySummary,
    });
  } catch (error) {
    console.error(
      "Weekly Attendance API Error:",
      error,
    );

    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});




router.get("/late-early-report", auth, isAdmin, async (req, res) => {
  try {
    const period = (req.query.period || "monthly").toLowerCase();
    const type = (req.query.type || "all").toLowerCase();
    const search = req.query.search?.trim() || "";
    const dateParam = req.query.date?.trim() || "";
    const fromParam = req.query.fromDate?.trim() || "";
    const toParam = req.query.toDate?.trim() || "";
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 500);
    const offset = (page - 1) * limit;

    /*
     * =========================================================
     * VALIDATION
     * =========================================================
     */

    if (!["daily", "weekly", "monthly"].includes(period)) {
      return res.status(400).json({
        success: false,
        message: "period must be daily, weekly or monthly",
      });
    }

    if (!["all", "late", "early"].includes(type)) {
      return res.status(400).json({
        success: false,
        message: "type must be all, late or early",
      });
    }

    const isValidYmd = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const d = new Date(`${value}T00:00:00Z`);
      return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
    };

    if (dateParam && !isValidYmd(dateParam)) {
      return res.status(400).json({
        success: false,
        message: "Invalid date. Use YYYY-MM-DD.",
      });
    }

    // Custom range: fromDate and toDate must come together
    if (Boolean(fromParam) !== Boolean(toParam)) {
      return res.status(400).json({
        success: false,
        message: "fromDate and toDate must be sent together.",
      });
    }

    const isCustom = Boolean(fromParam && toParam);

    if (isCustom) {
      if (!isValidYmd(fromParam) || !isValidYmd(toParam)) {
        return res.status(400).json({
          success: false,
          message: "Invalid fromDate or toDate. Use YYYY-MM-DD.",
        });
      }
      if (fromParam > toParam) {
        return res.status(400).json({
          success: false,
          message: "fromDate cannot be after toDate.",
        });
      }
    }

    /*
     * =========================================================
     * RESOLVE RANGE (computed in the database, IST)
     * custom  -> fromDate to toDate
     * daily   -> the selected day
     * weekly  -> Monday to Sunday containing the selected day
     * monthly -> first to last day of the month containing the selected day
     * default -> current month
     * =========================================================
     */

    const { rows: ctxRows } = await db.query(
      `
      WITH today AS (
        SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE AS d
      ),
      anchor AS (
        SELECT COALESCE(NULLIF($1, '')::DATE, (SELECT d FROM today)) AS d
      )
      SELECT
        TO_CHAR((SELECT d FROM today), 'YYYY-MM-DD') AS today,

        TO_CHAR(
          CASE
            WHEN $3::DATE IS NOT NULL THEN $3::DATE
            ELSE CASE $2
              WHEN 'daily' THEN anchor.d
              WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1)
              ELSE DATE_TRUNC('month', anchor.d)::DATE
            END
          END,
          'YYYY-MM-DD'
        ) AS range_start,

        TO_CHAR(
          CASE
            WHEN $4::DATE IS NOT NULL THEN $4::DATE
            ELSE CASE $2
              WHEN 'daily' THEN anchor.d
              WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1) + 6
              ELSE (DATE_TRUNC('month', anchor.d) + INTERVAL '1 month - 1 day')::DATE
            END
          END,
          'YYYY-MM-DD'
        ) AS range_end

      FROM anchor
      `,
      [dateParam, period, isCustom ? fromParam : null, isCustom ? toParam : null],
    );

    const { today, range_start: rangeStart, range_end: rangeEnd } = ctxRows[0];

    const anchorDate = isCustom ? toParam : dateParam;
    if (anchorDate && anchorDate > today) {
      return res.status(400).json({
        success: false,
        message: "Report cannot be generated for a future date.",
      });
    }

    /*
     * =========================================================
     * FILTERS
     * all   -> late arrival OR early go
     * late  -> late arrival only
     * early -> early go only
     * =========================================================
     */

    const params = [rangeStart, rangeEnd];
    let where = `
      wa.attendance_date BETWEEN $1::DATE AND $2::DATE
      AND COALESCE(o.or_is_active, FALSE) = TRUE
      AND (
        ast.status_name IS NULL
        OR LOWER(TRIM(ast.status_name)) NOT LIKE '%half%'
      )
      AND LOWER(TRIM(COALESCE(ast.status_name, ''))) NOT IN ('working', 'single punch')
    `;

    if (type === "late") {
      where += ` AND wa.is_late_arrived = TRUE`;
    } else if (type === "early") {
      where += ` AND wa.is_early_gone = TRUE`;
    } else {
      where += ` AND (wa.is_late_arrived = TRUE OR wa.is_early_gone = TRUE)`;
    }

    if (search) {
      params.push(`%${search}%`);
      const n = params.length;
      where += `
        AND (
          TRIM(wa.emp_id) ILIKE $${n}
          OR TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)) ILIKE $${n}
        )
      `;
    }

    const fromClause = `
  FROM public.weekly_attendance wa

  INNER JOIN public.organizations o
    ON TRIM(o.or_emp_id) = TRIM(wa.emp_id)

  INNER JOIN public.personal p
    ON p.pr_id = o.pr_id

  LEFT JOIN public.attendence_status ast
    ON ast.id = wa.status_id

  LEFT JOIN LATERAL (
    SELECT
      ar.ar_id,
      ar.ar_created_at,
      ar.ar_request_id,
      ar.ar_status
    FROM public.attendance_regularization ar
    WHERE ar.ar_pr_id = p.pr_id
      AND ar.ar_attendance_date = wa.attendance_date
    ORDER BY ar.ar_created_at DESC, ar.ar_id DESC
    LIMIT 1
  ) reg ON TRUE
`;

    /*
     * =========================================================
     * SUMMARY (same filters as the list)
     * =========================================================
     */

    const { rows: summaryRows } = await db.query(
      `
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE wa.is_late_arrived = TRUE) AS late_count,
        COUNT(*) FILTER (WHERE wa.is_early_gone = TRUE) AS early_count,
        COALESCE(SUM(wa.late_arrival) FILTER (WHERE wa.is_late_arrived = TRUE), 0) AS late_minutes,
        COALESCE(SUM(wa.early_go) FILTER (WHERE wa.is_early_gone = TRUE), 0) AS early_minutes,
        COUNT(DISTINCT TRIM(wa.emp_id)) AS employees
      ${fromClause}
      WHERE ${where}
      `,
      params,
    );

    const s = summaryRows[0];
    const totalItems = parseInt(s.total, 10) || 0;
    const lateMinutes = Number(s.late_minutes) || 0;
    const earlyMinutes = Number(s.early_minutes) || 0;

    /*
     * =========================================================
     * LIST
     * =========================================================
     */

    const listParams = [...params, limit, offset];
    const limitIdx = listParams.length - 1;
    const offsetIdx = listParams.length;

    const { rows } = await db.query(
      `
      SELECT
        TO_CHAR(wa.attendance_date, 'YYYY-MM-DD') AS date,
        TRIM(wa.emp_id) AS emp_id,
        TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)) AS name,
        wa.punch_in,
        wa.punch_out,
        TO_CHAR(wa.expected_hours, 'HH24:MI') AS expected_hours,
        COALESCE(wa.late_arrival, 0) AS late_minutes,
        COALESCE(wa.is_late_arrived, FALSE) AS is_late_arrived,
        COALESCE(wa.early_go, 0) AS early_minutes,
        COALESCE(wa.is_early_gone, FALSE) AS is_early_gone,
        ast.status_name AS status,
        ast.background_color,
        ast.font_color,
        TO_CHAR(reg.ar_created_at, 'YYYY-MM-DD') AS reg_request_date,
        reg.ar_request_id AS reg_request_type,
        reg.ar_status AS reg_status,
        reg.ar_id AS reg_id
      ${fromClause}
      WHERE ${where}
      ORDER BY wa.attendance_date DESC, TRIM(wa.emp_id) ASC
      LIMIT $${limitIdx}
      OFFSET $${offsetIdx}
      `,
      listParams,
    );

    /*
     * =========================================================
     * FORMAT
     * =========================================================
     */

    const formatTime = (value) =>
      value
        ? new Date(value).toLocaleTimeString("en-IN", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
          timeZone: "Asia/Kolkata",
        })
        : null;

    const formatMinutes = (m) => {
      const n = Number(m) || 0;
      if (n <= 0) return "-";
      const h = Math.floor(n / 60);
      const min = n % 60;
      return h > 0 ? `${h}h ${String(min).padStart(2, "0")}m` : `${min}m`;
    };

    const data = rows.map((row) => ({
      date: row.date,
      emp_id: row.emp_id,
      name: row.name || "-",
      punch_in: formatTime(row.punch_in),
      punch_out: formatTime(row.punch_out),
      expected_hours: row.expected_hours || "00:00",
      late: {
        flagged: row.is_late_arrived,
        minutes: Number(row.late_minutes) || 0,
        label: formatMinutes(row.late_minutes),
      },
      early_go: {
        flagged: row.is_early_gone,
        minutes: Number(row.early_minutes) || 0,
        label: formatMinutes(row.early_minutes),
      },
      regularization: row.reg_status
        ? {
          request_date: row.reg_request_date,
          request_type: row.reg_request_type,
          status: row.reg_status,
          reg_id: row.reg_id,
        }
        : null,
      status: row.status || "-",
      background_color: row.background_color || "#94A3B8",
      font_color: row.font_color || "#FFFFFF",
    }));

    return res.status(200).json({
      success: true,
      message: "Late and early go report fetched successfully",

      period,
      type,
      range: { from: rangeStart, to: rangeEnd },

      summary: {
        total_records: totalItems,
        employees: parseInt(s.employees, 10) || 0,
        late_count: parseInt(s.late_count, 10) || 0,
        early_count: parseInt(s.early_count, 10) || 0,
        late_minutes: lateMinutes,
        late_label: formatMinutes(lateMinutes),
        early_minutes: earlyMinutes,
        early_label: formatMinutes(earlyMinutes),
      },

      data,

      pagination: {
        currentPage: page,
        totalItems,
        totalPages: Math.max(Math.ceil(totalItems / limit), 1),
        limit,
      },
    });
  } catch (error) {
    console.error("Late/Early report error:", error);
    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

router.get("/incorrect-punch-report", auth, isAdmin, async (req, res) => {
  try {
    const period = (req.query.period || "monthly").toLowerCase();
    const type = (req.query.type || "all").toLowerCase();
    const search = req.query.search?.trim() || "";
    const dateParam = req.query.date?.trim() || "";
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 500);
    const offset = (page - 1) * limit;

    /*
     * =========================================================
     * VALIDATION
     * =========================================================
     */

    if (!["daily", "weekly", "monthly"].includes(period)) {
      return res.status(400).json({
        success: false,
        message: "period must be daily, weekly or monthly",
      });
    }

    if (!["all", "late", "early", "single"].includes(type)) {
      return res.status(400).json({
        success: false,
        message: "type must be all, late, early or single",
      });
    }

    const isValidYmd = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const d = new Date(`${value}T00:00:00Z`);
      return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
    };

    if (dateParam && !isValidYmd(dateParam)) {
      return res.status(400).json({
        success: false,
        message: "Invalid date. Use YYYY-MM-DD.",
      });
    }

    /*
     * =========================================================
     * RESOLVE RANGE (computed in the database, IST)
     * =========================================================
     */

    const { rows: ctxRows } = await db.query(
      `
      WITH today AS (
        SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE AS d
      ),
      anchor AS (
        SELECT COALESCE(NULLIF($1, '')::DATE, (SELECT d FROM today)) AS d
      )
      SELECT
        TO_CHAR((SELECT d FROM today), 'YYYY-MM-DD') AS today,

        TO_CHAR(
          CASE $2
            WHEN 'daily' THEN anchor.d
            WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1)
            ELSE DATE_TRUNC('month', anchor.d)::DATE
          END,
          'YYYY-MM-DD'
        ) AS range_start,

        TO_CHAR(
          CASE $2
            WHEN 'daily' THEN anchor.d
            WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1) + 6
            ELSE (DATE_TRUNC('month', anchor.d) + INTERVAL '1 month - 1 day')::DATE
          END,
          'YYYY-MM-DD'
        ) AS range_end

      FROM anchor
      `,
      [dateParam, period],
    );

    const { today, range_start: rangeStart, range_end: rangeEnd } = ctxRows[0];

    if (dateParam && dateParam > today) {
      return res.status(400).json({
        success: false,
        message: "Report cannot be generated for a future date.",
      });
    }

    /*
     * =========================================================
     * FILTERS
     * single punch = attendance status "Working"
     * (the frontend displays this status as "Single Punch")
     * =========================================================
     */

    const SINGLE_PUNCH_SQL = `(
  ast.status_name = 'Working'
  AND wa.attendance_date < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
)`;

    const params = [rangeStart, rangeEnd];
    let where = `
      wa.attendance_date BETWEEN $1::DATE AND $2::DATE
      AND COALESCE(o.or_is_active, FALSE) = TRUE
    `;

    if (type === "late") {
      where += ` AND wa.is_late_arrived = TRUE`;
    } else if (type === "early") {
      where += ` AND wa.is_early_gone = TRUE`;
    } else if (type === "single") {
      where += ` AND ${SINGLE_PUNCH_SQL}`;
    } else {
      where += ` AND (
        wa.is_late_arrived = TRUE
        OR wa.is_early_gone = TRUE
        OR ${SINGLE_PUNCH_SQL}
      )`;
    }

    if (search) {
      params.push(`%${search}%`);
      const n = params.length;
      where += `
        AND (
          TRIM(wa.emp_id) ILIKE $${n}
          OR TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)) ILIKE $${n}
        )
      `;
    }

    const fromClause = `
      FROM public.weekly_attendance wa

      INNER JOIN public.organizations o
        ON TRIM(o.or_emp_id) = TRIM(wa.emp_id)

      INNER JOIN public.personal p
        ON p.pr_id = o.pr_id

      LEFT JOIN public.attendence_status ast
        ON ast.id = wa.status_id
    `;

    /*
     * =========================================================
     * SUMMARY
     * =========================================================
     */

    const { rows: summaryRows } = await db.query(
      `
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE wa.is_late_arrived = TRUE) AS late_count,
        COUNT(*) FILTER (WHERE wa.is_early_gone = TRUE) AS early_count,
        COUNT(*) FILTER (WHERE ${SINGLE_PUNCH_SQL}) AS single_count,
        COALESCE(SUM(wa.late_arrival) FILTER (WHERE wa.is_late_arrived = TRUE), 0) AS late_minutes,
        COALESCE(SUM(wa.early_go) FILTER (WHERE wa.is_early_gone = TRUE), 0) AS early_minutes,
        COUNT(DISTINCT TRIM(wa.emp_id)) AS employees
      ${fromClause}
      WHERE ${where}
      `,
      params,
    );

    const s = summaryRows[0];
    const totalItems = parseInt(s.total, 10) || 0;
    const lateMinutes = Number(s.late_minutes) || 0;
    const earlyMinutes = Number(s.early_minutes) || 0;

    /*
     * =========================================================
     * LIST
     * =========================================================
     */

    const listParams = [...params, limit, offset];
    const limitIdx = listParams.length - 1;
    const offsetIdx = listParams.length;

    const { rows } = await db.query(
      `
      SELECT
        TO_CHAR(wa.attendance_date, 'YYYY-MM-DD') AS date,
        TRIM(wa.emp_id) AS emp_id,
        TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)) AS name,
        wa.punch_in,
        wa.punch_out,
        TO_CHAR(wa.expected_hours, 'HH24:MI') AS expected_hours,
        COALESCE(wa.late_arrival, 0) AS late_minutes,
        COALESCE(wa.is_late_arrived, FALSE) AS is_late_arrived,
        COALESCE(wa.early_go, 0) AS early_minutes,
        COALESCE(wa.is_early_gone, FALSE) AS is_early_gone,
        (${SINGLE_PUNCH_SQL}) AS is_single_punch,
        ast.status_name AS status,
        ast.background_color,
        ast.font_color
      ${fromClause}
      WHERE ${where}
      ORDER BY wa.attendance_date DESC, TRIM(wa.emp_id) ASC
      LIMIT $${limitIdx}
      OFFSET $${offsetIdx}
      `,
      listParams,
    );

    /*
     * =========================================================
     * FORMAT
     * =========================================================
     */

    const formatTime = (value) =>
      value
        ? new Date(value).toLocaleTimeString("en-IN", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
          timeZone: "Asia/Kolkata",
        })
        : null;

    const formatMinutes = (m) => {
      const n = Number(m) || 0;
      if (n <= 0) return "-";
      const h = Math.floor(n / 60);
      const min = n % 60;
      return h > 0 ? `${h}h ${String(min).padStart(2, "0")}m` : `${min}m`;
    };

    const data = rows.map((row) => {
      const issues = [];
      if (row.is_late_arrived) issues.push("late");
      if (row.is_early_gone) issues.push("early_go");
      if (row.is_single_punch) issues.push("single_punch");

      return {
        date: row.date,
        emp_id: row.emp_id,
        name: row.name || "-",
        punch_in: formatTime(row.punch_in),
        punch_out: formatTime(row.punch_out),
        expected_hours: row.expected_hours || "00:00",
        issues,
        late: {
          flagged: row.is_late_arrived,
          minutes: Number(row.late_minutes) || 0,
          label: formatMinutes(row.late_minutes),
        },
        early_go: {
          flagged: row.is_early_gone,
          minutes: Number(row.early_minutes) || 0,
          label: formatMinutes(row.early_minutes),
        },
        single_punch: {
          flagged: row.is_single_punch,
        },
        status: row.status || "-",
        background_color: row.background_color || "#94A3B8",
        font_color: row.font_color || "#FFFFFF",
      };
    });

    return res.status(200).json({
      success: true,
      message: "Incorrect punch report fetched successfully",

      period,
      type,
      range: { from: rangeStart, to: rangeEnd },

      summary: {
        total_records: totalItems,
        employees: parseInt(s.employees, 10) || 0,
        late_count: parseInt(s.late_count, 10) || 0,
        early_count: parseInt(s.early_count, 10) || 0,
        single_punch_count: parseInt(s.single_count, 10) || 0,
        late_minutes: lateMinutes,
        late_label: formatMinutes(lateMinutes),
        early_minutes: earlyMinutes,
        early_label: formatMinutes(earlyMinutes),
      },

      data,

      pagination: {
        currentPage: page,
        totalItems,
        totalPages: Math.max(Math.ceil(totalItems / limit), 1),
        limit,
      },
    });
  } catch (error) {
    console.error("Incorrect punch report error:", error);
    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

router.get("/half-day-report", auth, isAdmin, async (req, res) => {
  try {
    const period = (req.query.period || "monthly").toLowerCase();
    const search = req.query.search?.trim() || "";
    const dateParam = req.query.date?.trim() || "";
    const fromDate = req.query.fromDate?.trim() || "";
    const toDate = req.query.toDate?.trim() || "";

    /*
     * =========================================================
     * VALIDATION
     * =========================================================
     */

    if (!["daily", "weekly", "monthly"].includes(period)) {
      return res.status(400).json({
        success: false,
        message: "period must be daily, weekly or monthly",
      });
    }

    const isValidYmd = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const d = new Date(`${value}T00:00:00Z`);
      return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
    };

    if (dateParam && !isValidYmd(dateParam)) {
      return res.status(400).json({
        success: false,
        message: "Invalid date. Use YYYY-MM-DD.",
      });
    }

    if (fromDate || toDate) {
      if (!fromDate || !toDate) {
        return res.status(400).json({
          success: false,
          message: "Both fromDate and toDate are required.",
        });
      }
      if (!isValidYmd(fromDate) || !isValidYmd(toDate)) {
        return res.status(400).json({
          success: false,
          message: "Invalid date range. Use YYYY-MM-DD.",
        });
      }
      if (fromDate > toDate) {
        return res.status(400).json({
          success: false,
          message: "fromDate cannot be after toDate.",
        });
      }
    }

    /*
     * =========================================================
     * RESOLVE RANGE (computed in the database, IST)
     * =========================================================
     */

    const { rows: ctxRows } = await db.query(
      `
      WITH today AS (
        SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE AS d
      ),
      anchor AS (
        SELECT COALESCE(NULLIF($1, '')::DATE, (SELECT d FROM today)) AS d
      )
      SELECT
        TO_CHAR((SELECT d FROM today), 'YYYY-MM-DD') AS today,

        TO_CHAR(
          CASE $2
            WHEN 'daily' THEN anchor.d
            WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1)
            ELSE DATE_TRUNC('month', anchor.d)::DATE
          END,
          'YYYY-MM-DD'
        ) AS range_start,

        TO_CHAR(
          CASE $2
            WHEN 'daily' THEN anchor.d
            WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1) + 6
            ELSE (DATE_TRUNC('month', anchor.d) + INTERVAL '1 month - 1 day')::DATE
          END,
          'YYYY-MM-DD'
        ) AS range_end
      FROM anchor
      `,
      [dateParam, period],
    );

    const { today, range_start, range_end } = ctxRows[0];

    if (dateParam && dateParam > today) {
      return res.status(400).json({
        success: false,
        message: "Report cannot be generated for a future date.",
      });
    }

    let rangeStart = range_start;
    let rangeEnd = range_end;

    // Custom range overrides the period range. The end is capped at today.
    if (fromDate && toDate) {
      if (fromDate > today) {
        return res.status(400).json({
          success: false,
          message: "Report cannot be generated for a future date.",
        });
      }
      rangeStart = fromDate;
      rangeEnd = toDate > today ? today : toDate;
    }

    /*
     * =========================================================
     * FILTERS
     * half day = attendance status "Half Day"
     * =========================================================
     */

    const params = [rangeStart, rangeEnd];
    let where = `
      wa.attendance_date BETWEEN $1::DATE AND $2::DATE
      AND COALESCE(o.or_is_active, FALSE) = TRUE
      AND LOWER(TRIM(ast.status_name)) = 'half day'
    `;

    if (search) {
      params.push(`%${search}%`);
      const n = params.length;
      where += `
        AND (
          TRIM(wa.emp_id) ILIKE $${n}
          OR TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)) ILIKE $${n}
        )
      `;
    }

    const fromClause = `
      FROM public.weekly_attendance wa

      INNER JOIN public.organizations o
        ON TRIM(o.or_emp_id) = TRIM(wa.emp_id)

      INNER JOIN public.personal p
        ON p.pr_id = o.pr_id

      LEFT JOIN public.attendence_status ast
        ON ast.id = wa.status_id

      LEFT JOIN LATERAL (
        SELECT
          ar.ar_created_at,
          ar.ar_request_id,
          ar.ar_status,
          ar.ar_id
        FROM public.attendance_regularization ar
        WHERE ar.ar_pr_id = p.pr_id
          AND ar.ar_attendance_date = wa.attendance_date
        ORDER BY ar.ar_created_at DESC, ar.ar_id DESC
        LIMIT 1
      ) reg ON TRUE
    `;

    /*
     * =========================================================
     * LIST (no pagination)
     * =========================================================
     */

    const { rows } = await db.query(
      `
      SELECT
        TO_CHAR(wa.attendance_date, 'YYYY-MM-DD') AS date,
        TRIM(wa.emp_id) AS emp_id,
        TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)) AS name,
        wa.punch_in,
        wa.punch_out,
        TO_CHAR(wa.expected_hours, 'HH24:MI') AS expected_hours,
        ast.status_name AS status,
        ast.background_color,
        ast.font_color,
        TO_CHAR(reg.ar_created_at, 'YYYY-MM-DD') AS reg_request_date,
        reg.ar_request_id AS reg_request_type,
        reg.ar_status AS reg_status,
        reg.ar_id AS reg_id
      ${fromClause}
      WHERE ${where}
      ORDER BY wa.attendance_date DESC, TRIM(wa.emp_id) ASC
      `,
      params,
    );

    /*
     * =========================================================
     * FORMAT
     * =========================================================
     */

    const formatTime = (value) =>
      value
        ? new Date(value).toLocaleTimeString("en-IN", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
          timeZone: "Asia/Kolkata",
        })
        : null;

    const data = rows.map((row) => ({
      date: row.date,
      emp_id: row.emp_id,
      name: row.name || "-",
      punch_in: formatTime(row.punch_in),
      punch_out: formatTime(row.punch_out),
      expected_hours: row.expected_hours || "00:00",
      status: row.status || "Half Day",
      background_color: row.background_color || "#94A3B8",
      font_color: row.font_color || "#FFFFFF",
      regularization: row.reg_status
        ? {
          request_date: row.reg_request_date,
          request_type: row.reg_request_type,
          status: row.reg_status,
          reg_id: row.reg_id,
        }
        : null,
    }));

    return res.status(200).json({
      success: true,
      message: "Half day report fetched successfully",
      period,
      range: { from: rangeStart, to: rangeEnd },
      total_records: data.length,
      data,
    });
  } catch (error) {
    console.error("Half day report error:", error);
    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

router.get("/missing-punch-single-report", auth, isAdmin, async (req, res) => {
  try {
    const period = (req.query.period || "monthly").toLowerCase();
    const search = req.query.search?.trim() || "";
    const dateParam = req.query.date?.trim() || "";
    const fromParam = req.query.fromDate?.trim() || "";
    const toParam = req.query.toDate?.trim() || "";

    /*
     * =========================================================
     * VALIDATION
     * =========================================================
     */

    if (!["daily", "weekly", "monthly"].includes(period)) {
      return res.status(400).json({
        success: false,
        message: "period must be daily, weekly or monthly",
      });
    }

    const isValidYmd = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const d = new Date(`${value}T00:00:00Z`);
      return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
    };

    if (dateParam && !isValidYmd(dateParam)) {
      return res.status(400).json({
        success: false,
        message: "Invalid date. Use YYYY-MM-DD.",
      });
    }

    // Custom range: fromDate and toDate must come together
    if (Boolean(fromParam) !== Boolean(toParam)) {
      return res.status(400).json({
        success: false,
        message: "fromDate and toDate must be sent together.",
      });
    }

    const isCustom = Boolean(fromParam && toParam);

    if (isCustom) {
      if (!isValidYmd(fromParam) || !isValidYmd(toParam)) {
        return res.status(400).json({
          success: false,
          message: "Invalid fromDate or toDate. Use YYYY-MM-DD.",
        });
      }
      if (fromParam > toParam) {
        return res.status(400).json({
          success: false,
          message: "fromDate cannot be after toDate.",
        });
      }
    }

    /*
     * =========================================================
     * RESOLVE RANGE (computed in the database, IST)
     * custom  -> fromDate to toDate
     * daily   -> the selected day
     * weekly  -> Monday to Sunday containing the selected day
     * monthly -> first to last day of the month containing the selected day
     * =========================================================
     */

    const { rows: ctxRows } = await db.query(
      `
      WITH today AS (
        SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE AS d
      ),
      anchor AS (
        SELECT COALESCE(NULLIF($1, '')::DATE, (SELECT d FROM today)) AS d
      )
      SELECT
        TO_CHAR((SELECT d FROM today), 'YYYY-MM-DD') AS today,

        TO_CHAR(
          CASE
            WHEN $3::DATE IS NOT NULL THEN $3::DATE
            ELSE CASE $2
              WHEN 'daily' THEN anchor.d
              WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1)
              ELSE DATE_TRUNC('month', anchor.d)::DATE
            END
          END,
          'YYYY-MM-DD'
        ) AS range_start,

        TO_CHAR(
          CASE
            WHEN $4::DATE IS NOT NULL THEN $4::DATE
            ELSE CASE $2
              WHEN 'daily' THEN anchor.d
              WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1) + 6
              ELSE (DATE_TRUNC('month', anchor.d) + INTERVAL '1 month - 1 day')::DATE
            END
          END,
          'YYYY-MM-DD'
        ) AS range_end
      FROM anchor
      `,
      [
        dateParam,
        period,
        isCustom ? fromParam : null,
        isCustom ? toParam : null,
      ],
    );

    const { today, range_start: rangeStart, range_end: rangeEnd } = ctxRows[0];

    const anchorDate = isCustom ? toParam : dateParam;
    if (anchorDate && anchorDate > today) {
      return res.status(400).json({
        success: false,
        message: "Report cannot be generated for a future date.",
      });
    }

    /*
     * =========================================================
     * FILTERS
     * Missing = punch_in or punch_out is NULL (or both).
     * Today is included. The frontend applies the 11:00 and 21:00
     * cutoffs, so open shifts are not flagged before they are due.
     * =========================================================
     */

    const params = [rangeStart, rangeEnd];
    let where = `
      wa.attendance_date BETWEEN $1::DATE AND $2::DATE
      AND COALESCE(o.or_is_active, FALSE) = TRUE
      AND ((wa.punch_in IS NULL) <> (wa.punch_out IS NULL))
      AND EXTRACT(DOW FROM wa.attendance_date) <> 0
    `;

    if (search) {
      params.push(`%${search}%`);
      const n = params.length;
      where += `
        AND (
          TRIM(wa.emp_id) ILIKE $${n}
          OR TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)) ILIKE $${n}
        )
      `;
    }

    const fromClause = `
      FROM public.weekly_attendance wa

      INNER JOIN public.organizations o
        ON TRIM(o.or_emp_id) = TRIM(wa.emp_id)

      INNER JOIN public.personal p
        ON p.pr_id = o.pr_id

      LEFT JOIN LATERAL (
      SELECT
        ar.ar_id,
        ar.ar_created_at,
        ar.ar_request_id,
        ar.ar_status
        FROM public.attendance_regularization ar
        WHERE ar.ar_pr_id = p.pr_id
          AND ar.ar_attendance_date = wa.attendance_date
        ORDER BY ar.ar_created_at DESC, ar.ar_id DESC
        LIMIT 1
      ) reg ON TRUE
    `;

    /*
     * =========================================================
     * LIST (no pagination)
     * Times are formatted in SQL so the wall-clock value is kept as stored.
     * =========================================================
     */

    const { rows } = await db.query(
      `
      SELECT
        TO_CHAR(wa.attendance_date, 'YYYY-MM-DD') AS date,
        TRIM(wa.emp_id) AS emp_id,
        TRIM(CONCAT_WS(' ', p.pr_first_name, p.pr_last_name)) AS name,
        TO_CHAR(wa.punch_in, 'HH12:MI AM') AS punch_in,
        TO_CHAR(wa.punch_out, 'HH12:MI AM') AS punch_out,
        TO_CHAR(wa.expected_hours, 'HH24:MI') AS expected_hours,
        TO_CHAR(reg.ar_created_at, 'YYYY-MM-DD') AS reg_request_date,
        reg.ar_request_id AS reg_request_type,
        reg.ar_status AS reg_status,
        reg.ar_id AS reg_id
      ${fromClause}
      WHERE ${where}
      ORDER BY wa.attendance_date DESC, TRIM(wa.emp_id) ASC
      `,
      params,
    );

    const data = rows.map((row) => ({
      date: row.date,
      emp_id: row.emp_id,
      name: row.name || "-",
      punch_in: row.punch_in || null,
      punch_out: row.punch_out || null,
      expected_hours: row.expected_hours || "00:00",
      regularization: row.reg_status
        ? {
          request_date: row.reg_request_date,
          request_type: row.reg_request_type,
          status: row.reg_status,
          reg_id: row.reg_id,
        }
        : null,
    }));

    return res.status(200).json({
      success: true,
      message: "Missing punch report fetched successfully",
      period,
      range: { from: rangeStart, to: rangeEnd },
      total_records: data.length,
      data,
    });
  } catch (error) {
    console.error("Missing punch report error:", error);
    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});


const LEAVE_MAX_LIMIT = 500;

router.get("/leave-report", auth, isAdmin, async (req, res) => {
  try {
    const period = (req.query.period || "monthly").toLowerCase();
    const search = req.query.search?.trim() || "";
    const dateParam = req.query.date?.trim() || "";
    const fromParam = req.query.fromDate?.trim() || "";
    const toParam = req.query.toDate?.trim() || "";
    const leaveType = (req.query.leaveType || "all").trim().toLowerCase();
    const status = (req.query.status || "all").trim().toLowerCase();
    const pageParam = req.query.page?.toString().trim() || "";
    const limitParam = req.query.limit?.toString().trim() || "";

    /*
     * =========================================================
     * VALIDATION
     * =========================================================
     */

    if (!["daily", "weekly", "monthly"].includes(period)) {
      return res.status(400).json({
        success: false,
        message: "period must be daily, weekly or monthly",
      });
    }

    const isPositiveInt = (v) => /^[1-9]\d*$/.test(v);

    if (pageParam && !isPositiveInt(pageParam)) {
      return res.status(400).json({
        success: false,
        message: "page must be a positive number",
      });
    }

    if (limitParam && !isPositiveInt(limitParam)) {
      return res.status(400).json({
        success: false,
        message: "limit must be a positive number",
      });
    }

    if (search.length > 100) {
      return res.status(400).json({
        success: false,
        message: "search is too long",
      });
    }

    const isValidYmd = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const d = new Date(`${value}T00:00:00Z`);
      return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
    };

    if (dateParam && !isValidYmd(dateParam)) {
      return res.status(400).json({
        success: false,
        message: "Invalid date. Use YYYY-MM-DD.",
      });
    }

    // Custom range: fromDate and toDate must come together
    if (Boolean(fromParam) !== Boolean(toParam)) {
      return res.status(400).json({
        success: false,
        message: "fromDate and toDate must be sent together.",
      });
    }

    const isCustom = Boolean(fromParam && toParam);

    if (isCustom) {
      if (!isValidYmd(fromParam) || !isValidYmd(toParam)) {
        return res.status(400).json({
          success: false,
          message: "Invalid fromDate or toDate. Use YYYY-MM-DD.",
        });
      }
      if (fromParam > toParam) {
        return res.status(400).json({
          success: false,
          message: "fromDate cannot be after toDate.",
        });
      }
    }

    /*
     * =========================================================
     * RESOLVE RANGE (computed in the database, IST)
     * custom  -> fromDate to toDate
     * daily   -> the selected day
     * weekly  -> Monday to Sunday containing the selected day
     * monthly -> first to last day of the month containing the selected day
     * =========================================================
     */

    const { rows: ctxRows } = await db.query(
      `
      WITH today AS (
        SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE AS d
      ),
      anchor AS (
        SELECT COALESCE(NULLIF($1, '')::DATE, (SELECT d FROM today)) AS d
      )
      SELECT
        TO_CHAR((SELECT d FROM today), 'YYYY-MM-DD') AS today,

        TO_CHAR(
          CASE
            WHEN $3::DATE IS NOT NULL THEN $3::DATE
            ELSE CASE $2
              WHEN 'daily' THEN anchor.d
              WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1)
              ELSE DATE_TRUNC('month', anchor.d)::DATE
            END
          END,
          'YYYY-MM-DD'
        ) AS range_start,

        TO_CHAR(
          CASE
            WHEN $4::DATE IS NOT NULL THEN $4::DATE
            ELSE CASE $2
              WHEN 'daily' THEN anchor.d
              WHEN 'weekly' THEN anchor.d - (EXTRACT(ISODOW FROM anchor.d)::INT - 1) + 6
              ELSE (DATE_TRUNC('month', anchor.d) + INTERVAL '1 month - 1 day')::DATE
            END
          END,
          'YYYY-MM-DD'
        ) AS range_end
      FROM anchor
      `,
      [
        dateParam,
        period,
        isCustom ? fromParam : null,
        isCustom ? toParam : null,
      ],
    );

    const { today, range_start: rangeStart, range_end: rangeEnd } = ctxRows[0];

    const anchorDate = isCustom ? toParam : dateParam;
    if (anchorDate && anchorDate > today) {
      return res.status(400).json({
        success: false,
        message: "Report cannot be generated for a future date.",
      });
    }

    /*
     * =========================================================
     * FILTERS
     * A leave is included if any of its days falls inside the range.
     * =========================================================
     */

    const params = [rangeStart, rangeEnd];
    let where = `
      lr.lr_from_date <= $2::DATE
      AND lr.lr_to_date >= $1::DATE
      AND COALESCE(employee.or_is_active, FALSE) = TRUE
    `;

    if (leaveType !== "all") {
      params.push(leaveType);
      where += ` AND LOWER(TRIM(lt.lt_leave_type_name)) = $${params.length}`;
    }

    if (status !== "all") {
      params.push(status);
      where += ` AND LOWER(TRIM(ls.ls_leave_status_name)) = $${params.length}`;
    }

    if (search) {
      params.push(`%${search}%`);
      const n = params.length;
      where += `
        AND (
          TRIM(employee.or_emp_id::TEXT) ILIKE $${n}
          OR TRIM(CONCAT_WS(' ', pr.pr_first_name, pr.pr_last_name)) ILIKE $${n}
        )
      `;
    }

    const fromClause = `
      FROM public.leave_requests lr

      INNER JOIN public.organizations employee
        ON employee.pr_id = lr.lr_pr_id

      INNER JOIN public.personal pr
        ON pr.pr_id = lr.lr_pr_id

      INNER JOIN public.leave_types lt
        ON lt.lt_leave_type_id = lr.lr_leave_type_id

      INNER JOIN public.leave_status ls
        ON ls.ls_leave_status_id = lr.lr_status_id

      LEFT JOIN public.personal ap
        ON ap.pr_id::TEXT = lr.lr_approver_by::TEXT
    `;

    /*
     * =========================================================
     * COUNT (for pagination totals)
     * =========================================================
     */

    const { rows: countRows } = await db.query(
      `SELECT COUNT(*)::INT AS total ${fromClause} WHERE ${where}`,
      params,
    );
    const total = countRows[0]?.total ?? 0;

    /*
     * =========================================================
     * PAGING
     * No limit means "return everything" (kept for existing callers)
     * =========================================================
     */

    const pageSize = limitParam
      ? Math.min(Number(limitParam), LEAVE_MAX_LIMIT)
      : null;
    const currentPage = pageParam ? Number(pageParam) : 1;
    const totalPages = pageSize
      ? Math.ceil(total / pageSize)
      : total
        ? 1
        : 0;

    const listParams = [...params];
    let pagingSql = "";
    if (pageSize) {
      listParams.push(pageSize, (currentPage - 1) * pageSize);
      pagingSql = `LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`;
    }

    /*
     * =========================================================
     * LIST
     * =========================================================
     */

    const { rows } = await db.query(
      `
      SELECT
        lr.lr_leave_request_id AS id,
        TRIM(employee.or_emp_id::TEXT) AS emp_id,
        TRIM(CONCAT_WS(' ', pr.pr_first_name, pr.pr_last_name)) AS name,
        lt.lt_leave_type_name AS leave_type,
        TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS from_date,
        TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS to_date,
        lr.lr_total_days AS total_days,
        TO_CHAR(lr.lr_applied_at, 'YYYY-MM-DD') AS applied_on,
        lr.lr_reason AS reason,
        ls.ls_leave_status_name AS status,
        TRIM(CONCAT_WS(' ', ap.pr_first_name, ap.pr_last_name)) AS approved_by
      ${fromClause}
      WHERE ${where}
      ORDER BY
        lr.lr_from_date DESC,
        TRIM(employee.or_emp_id::TEXT) ASC,
        lr.lr_leave_request_id DESC
      ${pagingSql}
      `,
      listParams,
    );

    const data = rows.map((row) => ({
      id: row.id,
      emp_id: row.emp_id,
      name: row.name || "-",
      leave_type: row.leave_type || "-",
      from_date: row.from_date,
      to_date: row.to_date,
      total_days: Number(row.total_days) || 0,
      applied_on: row.applied_on,
      reason: row.reason || "-",
      status: row.status || "-",
      approved_by: row.approved_by || "--",
    }));

    return res.status(200).json({
      success: true,
      message: "Leave report fetched successfully",
      period,
      range: { from: rangeStart, to: rangeEnd },
      total_records: total,
      data,
      pagination: {
        page: currentPage,
        limit: pageSize,
        total,
        totalRecords: total,
        totalPages,
      },
    });
  } catch (error) {
    console.error("Leave report error:", error);
    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

module.exports = router;
