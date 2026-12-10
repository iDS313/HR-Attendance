// controllers/myAttendanceReportController.js
const db = require("../models");
const { sequelize } = require("../db/SequelizeDB");

const getLoggedInPrId = (req) => {
  const prId =
    req.user?.pr_id ?? req.user?.Pr_Id ?? req.user?.user_id ?? req.user?.id;
  const parsed = Number(prId);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    const error = new Error("Employee information not found in token.");
    error.statusCode = 401;
    throw error;
  }
  return parsed;
};

const isValidYmd = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

// Type-specific filters. Employee is always restricted by o.pr_id = $1.
const REPORT_FILTERS = {
  "late-early": `
    AND (wa.is_late_arrived = TRUE OR wa.is_early_gone = TRUE)
    AND LOWER(TRIM(COALESCE(ast.status_name, ''))) NOT LIKE '%half%'
    AND LOWER(TRIM(COALESCE(ast.status_name, ''))) NOT IN ('working', 'single punch')
  `,
  "half-day": `
    AND LOWER(TRIM(COALESCE(ast.status_name, ''))) = 'half day'
  `,
  "missing-punch": `
    AND EXTRACT(DOW FROM wa.attendance_date) <> 0
    AND (
      (wa.punch_in IS NULL AND wa.punch_out IS NOT NULL
        AND (wa.attendance_date < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
             OR (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::TIME >= TIME '11:00'))
      OR
      (wa.punch_out IS NULL AND wa.punch_in IS NOT NULL
        AND (wa.attendance_date < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
             OR (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::TIME >= TIME '21:00'))
    )
  `,
};

// fromDate and toDate are null unless a custom range was requested
const resolveRange = async ({ dateParam, period, fromDate, toDate }) => {
  const [row] = await sequelize.query(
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
    {
      bind: [dateParam, period, fromDate, toDate],
      type: sequelize.QueryTypes.SELECT,
    },
  );
  return row;
};

exports.getMyAttendanceReport = async (req, res) => {
  try {
    const prId = getLoggedInPrId(req);
    const type = String(req.params.type || "").toLowerCase();
    const period = String(req.query.period || "monthly").toLowerCase();
    const dateParam = String(req.query.date || "").trim();
    const fromParam = String(req.query.fromDate || "").trim();
    const toParam = String(req.query.toDate || "").trim();

    if (!REPORT_FILTERS[type]) {
      return res.status(400).json({
        success: false,
        message: "Unknown report type. Use late-early, half-day or missing-punch.",
      });
    }

    if (!["daily", "weekly", "monthly"].includes(period)) {
      return res.status(400).json({
        success: false,
        message: "period must be daily, weekly or monthly",
      });
    }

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

    const range = await resolveRange({
      dateParam,
      period,
      fromDate: isCustom ? fromParam : null,
      toDate: isCustom ? toParam : null,
    });

    const today = range.today;
    const rangeStart = range.range_start;
    const rangeEnd = range.range_end;

    const anchorDate = isCustom ? toParam : dateParam;
    if (anchorDate && anchorDate > today) {
      return res.status(400).json({
        success: false,
        message: "Report cannot be generated for a future date.",
      });
    }

    const rows = await sequelize.query(
      `
      SELECT
        TO_CHAR(wa.attendance_date, 'YYYY-MM-DD') AS date,
        TO_CHAR(wa.punch_in, 'HH12:MI AM') AS punch_in,
        TO_CHAR(wa.punch_out, 'HH12:MI AM') AS punch_out,
        TO_CHAR(wa.expected_hours, 'HH24:MI') AS expected_hours,
        ast.status_name AS status,
        ast.background_color,
        ast.font_color,
        COALESCE(wa.is_late_arrived, FALSE) AS is_late,
        COALESCE(wa.late_arrival, 0) AS late_minutes,
        COALESCE(wa.is_early_gone, FALSE) AS is_early,
        COALESCE(wa.early_go, 0) AS early_minutes,
        (wa.punch_in IS NULL) AS missing_in,
        (wa.punch_out IS NULL) AS missing_out,
        TO_CHAR(reg.ar_created_at, 'YYYY-MM-DD') AS reg_request_date,
        reg.ar_reason AS reg_request_type,
        reg.ar_status AS reg_status
      FROM public.weekly_attendance wa

      INNER JOIN public.organizations o
        ON TRIM(o.or_emp_id) = TRIM(wa.emp_id)

      INNER JOIN public.personal p
        ON p.pr_id = o.pr_id

      LEFT JOIN public.attendence_status ast
        ON ast.id = wa.status_id

      LEFT JOIN LATERAL (
        SELECT ar.ar_created_at, ar.ar_reason, ar.ar_status
        FROM public.attendance_regularization ar
        WHERE ar.ar_pr_id = p.pr_id
          AND ar.ar_attendance_date = wa.attendance_date
        ORDER BY ar.ar_created_at DESC, ar.ar_id DESC
        LIMIT 1
      ) reg ON TRUE

      WHERE wa.attendance_date BETWEEN $2::DATE AND $3::DATE
        AND o.pr_id = $1
        AND COALESCE(o.or_is_active, FALSE) = TRUE
        ${REPORT_FILTERS[type]}
      ORDER BY wa.attendance_date DESC
      `,
      {
        bind: [prId, rangeStart, rangeEnd],
        type: sequelize.QueryTypes.SELECT,
      },
    );

    const data = rows.map((r) => ({
      date: r.date,
      punch_in: r.punch_in || null,
      punch_out: r.punch_out || null,
      expected_hours: r.expected_hours || "00:00",
      status: r.status || "-",
      background_color: r.background_color || "#94A3B8",
      font_color: r.font_color || "#FFFFFF",
      late: { flagged: r.is_late, minutes: Number(r.late_minutes) || 0 },
      early_go: { flagged: r.is_early, minutes: Number(r.early_minutes) || 0 },
      missing: { in: r.missing_in, out: r.missing_out },
      regularization: r.reg_status
        ? {
            request_date: r.reg_request_date,
            request_type: r.reg_request_type,
            status: r.reg_status,
          }
        : null,
    }));

    return res.status(200).json({
      success: true,
      message: "Attendance report fetched successfully",
      type,
      period,
      range: { from: rangeStart, to: rangeEnd },
      total_records: data.length,
      data,
    });
  } catch (error) {
    console.error("My attendance report error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
    });
  }
};