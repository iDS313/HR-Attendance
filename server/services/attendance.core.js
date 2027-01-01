/**
 * Shared attendance engine.
 *
 * One SQL pipeline, used by the daily / weekly / monthly services.
 * Only the target table differs.
 *
 * SHIFT RESOLUTION (per employee, per date)
 *   1. Look in employee_shift_roster for an active row covering the date
 *      (latest effective_from wins).
 *   2. If that roster row points to an ACTIVE shift_master row  -> use shift_master.
 *   3. If no roster covers the date, use the active GS-01 shift.
 *   4. If GS-01 is unavailable, use attendance_settings and
 *      attendance_weekly_rules (ISODOW).
 *   Shift fields fall back individually to attendance settings when missing.
 *
 * PUNCHES (several in / out punches per day)
 *   Devices send punch_type = 'IN' for every scan, so punch_type is ignored.
 *   1. A punch closer than PUNCH_DEBOUNCE_SECONDS to the previous punch of the
 *      same day is a double scan and is dropped.
 *   2. punch_in  = first punch of the day.
 *      punch_out = last punch of the day (NULL while there is only one punch).
 *   3. Worked time = punch_out - punch_in, reduced by the unpaid breaks that
 *      overlap it.
 *
 * STATUS RULE (priority order)
 *   1. Holiday
 *   2. Weekly Off
 *   3. No punch + approved paid leave      -> Leave
 *   4. No punch + approved unpaid leave    -> Unpaid Leave
 *      No punch + approved half-day leave  -> Half Day Leave
 *   5. No punch, no leave                  -> Absent
 *   When there is a punch, approved leave is ignored and the punch times decide:
 *   6. Punch far outside the shift         -> Irregular Punch
 *   7. Only one punch                      -> Single Punch
 *   8. Two or more punches:
 *        worked >= expected - (grace_in + grace_out)  -> Present
 *        worked >= half_day_hours                     -> Half Day
 *        otherwise                                    -> Short Attendance
 *
 * FLAGS (never change the status)
 *   is_late_arrived : first IN > expected start + grace_in
 *   is_early_gone   : last OUT < expected end - EARLY_GO_THRESHOLD_MINUTES
 *   Both also apply on leave days that have punches. A FIRST_HALF leave skips
 *   the late flag and a SECOND_HALF leave skips the early-go flag.
 *
 * VERSIONED ROWS (attendance regularization)
 *   The target tables keep one row per VERSION of a day. Exactly one row per
 *   employee and date has is_current = TRUE, and this cron only reads and
 *   writes current rows. HR regularization marks the old row is_current = FALSE
 *   and inserts a new current row (is_regularized = TRUE) that the cron never
 *   overwrites. Reverting flips the flags back.
 *   Requires the partial unique index:
 *     UNIQUE (emp_id, attendance_date) WHERE is_current
 *
 * PUNCH ASSIGNMENT
 *   Every punch belongs to its own calendar date (IST).
 *   Overnight shift handling is intentionally not implemented yet.
 */

const BACKFILL_START_DATE =
  process.env.ATTENDANCE_BACKFILL_START_DATE || "2025-07-01";

if (!/^\d{4}-\d{2}-\d{2}$/.test(BACKFILL_START_DATE)) {
  throw new Error("ATTENDANCE_BACKFILL_START_DATE must be YYYY-MM-DD");
}

const EARLY_GO_THRESHOLD_MINUTES = 60;

// First punch this many minutes BEFORE shift start, or last punch this many
// minutes AFTER shift end, makes the day's status "Irregular Punch".
const IRREGULAR_PUNCH_MINUTES = 100;

// A punch closer than this to the previous punch is treated as a double scan.
const PUNCH_DEBOUNCE_SECONDS = 60;

const ALLOWED_TABLES = new Set([
  "daily_attendance",
  "weekly_attendance",
  "monthly_attendance",
]);

/* ---------- reusable SQL fragments ---------- */

// Resolve the employee's shift for a date. An active roster takes priority.
// When no active roster covers the date, use the active GS-01 General Shift
// as the automatic fallback instead of reverting to office attendance times.
const rosterLateral = (prExpr, dateExpr, shiftAlias = "sm") => `
  LEFT JOIN LATERAL
  (
    SELECT resolved.*
    FROM (
      SELECT
        r.esr_roster_id,
        r.esr_pr_id,
        r.esr_shift_id,
        r.esr_effective_from,
        r.esr_effective_to,
        r.esr_assignment_type,
        0 AS fallback_priority
      FROM public.employee_shift_roster r
      WHERE r.esr_pr_id = ${prExpr}
        AND r.esr_isactive = TRUE
        AND r.esr_effective_from <= ${dateExpr}
        AND (r.esr_effective_to IS NULL OR r.esr_effective_to >= ${dateExpr})

      UNION ALL

      SELECT
        NULL::bigint AS esr_roster_id,
        ${prExpr}::integer AS esr_pr_id,
        gs.sm_shift_id AS esr_shift_id,
        NULL::date AS esr_effective_from,
        NULL::date AS esr_effective_to,
        'AUTO_DEFAULT'::varchar AS esr_assignment_type,
        1 AS fallback_priority
      FROM public.shift_master gs
      WHERE gs.sm_shift_code = 'GS-01'
        AND gs.sm_isactive = TRUE
    ) resolved
    ORDER BY resolved.fallback_priority, resolved.esr_effective_from DESC NULLS LAST,
      resolved.esr_roster_id DESC NULLS LAST
    LIMIT 1
  ) r ON TRUE

  LEFT JOIN public.shift_master ${shiftAlias}
    ON ${shiftAlias}.sm_shift_id = r.esr_shift_id
   AND ${shiftAlias}.sm_isactive = TRUE
`;

// Fallback rule from attendance_settings (+ weekly rule for that weekday).
const defaultsLateral = (dateExpr) => `
  LEFT JOIN LATERAL
  (
    SELECT
      COALESCE(wr.start_time, cfg.office_start_time) AS start_time,
      COALESCE(wr.end_time, cfg.office_end_time) AS end_time,
      COALESCE(cfg.grace_period_minutes, 0) AS grace_in_minutes,
      COALESCE(cfg.early_go_minutes, 0) AS grace_out_minutes,
      COALESCE(cfg.early_go_minutes, ${EARLY_GO_THRESHOLD_MINUTES}) AS early_go_minutes,
      wr.half_day_hours,
      wr.full_day_hours,
      COALESCE(wr.is_working_day, TRUE) AS is_working_day
    FROM public.attendance_settings cfg
    LEFT JOIN public.attendance_weekly_rules wr
      ON wr.attendance_setting_id = cfg.id
     AND wr.day_of_week = EXTRACT(ISODOW FROM ${dateExpr})::INTEGER
    WHERE cfg.is_active = TRUE
    ORDER BY cfg.id DESC
    LIMIT 1
  ) defaults ON TRUE
`;

// shift_master value first, attendance_settings value second.
const shiftColumns = `
    r.esr_roster_id,
    CASE WHEN sm.sm_shift_id IS NOT NULL THEN r.esr_shift_id END AS esr_shift_id,
    sm.sm_shift_name,
    COALESCE(sm.sm_start_time, defaults.start_time) AS sm_start_time,
    COALESCE(sm.sm_end_time, defaults.end_time) AS sm_end_time,
    COALESCE(sm.sm_grace_in_minutes, defaults.grace_in_minutes, 0) AS sm_grace_in_minutes,
    COALESCE(sm.sm_grace_out_minutes, defaults.grace_out_minutes, 0) AS sm_grace_out_minutes,
    COALESCE(sm.sm_early_go_minutes, defaults.early_go_minutes, ${EARLY_GO_THRESHOLD_MINUTES}) AS sm_early_go_minutes,
    COALESCE(sm.sm_half_day_hours, defaults.half_day_hours) AS sm_half_day_hours,
    COALESCE(
      sm.sm_expected_hours,
      CASE
        WHEN sm.sm_shift_id IS NULL THEN NULL
        WHEN sm.sm_end_time <= sm.sm_start_time
          THEN EXTRACT(EPOCH FROM (sm.sm_end_time - sm.sm_start_time)) / 3600 + 24
        ELSE EXTRACT(EPOCH FROM (sm.sm_end_time - sm.sm_start_time)) / 3600
      END,
      defaults.full_day_hours,
      CASE
        WHEN defaults.start_time IS NULL OR defaults.end_time IS NULL THEN NULL
        WHEN defaults.end_time <= defaults.start_time
          THEN EXTRACT(EPOCH FROM (defaults.end_time - defaults.start_time)) / 3600 + 24
        ELSE EXTRACT(EPOCH FROM (defaults.end_time - defaults.start_time)) / 3600
      END
    ) AS sm_expected_hours,
    COALESCE(sm.sm_is_overnight, defaults.end_time <= defaults.start_time, FALSE) AS sm_is_overnight,
    COALESCE(defaults.is_working_day, TRUE) AS default_is_working_day
`;

// Holiday / weekly off: no late / early-go flags.
const EXCLUDED_DAY = `(dk.is_holiday OR dk.is_weekly_off)`;

// A regularized row where HR supplied only the PUNCH IN.
// The punch out still has to come from attendance_logs, so the cron may update it.
const openPunchOut = (t, table) => {
  const hasLog = (type) => `
    EXISTS (
      SELECT 1 FROM public.attendance_logs rl
      WHERE TRIM(rl.emp_id) = ${t}.emp_id
        AND COALESCE(rl.is_active, TRUE) = TRUE
        AND CASE WHEN rl.device_sn = 'ATTENDANCE_REGULARIZATION' THEN
              rl.raw_log::jsonb ->> 'request_id' = ${t}.regularization_id::text
              AND rl.raw_log::jsonb ->> 'type' = '${type}'
            ELSE FALSE END
    )`;

  return `(
    ${t}.is_regularized = TRUE
    AND ${hasLog("PUNCH_IN")}
    AND NOT ${hasLog("PUNCH_OUT")}
    /* not if the day already had a punch out when HR approved:
       then HR only corrected the punch in, and the row stays locked */
    AND NOT EXISTS (
      SELECT 1 FROM ${table} old
      WHERE old.emp_id = ${t}.emp_id
        AND old.attendance_date = ${t}.attendance_date
        AND old.is_current = FALSE
        AND old.superseded_by_regularization_id = ${t}.regularization_id
        AND old.punch_out IS NOT NULL
    )
  )`;
};

function buildAttendanceQuery({ table, notify = false }) {
  if (!ALLOWED_TABLES.has(table)) {
    throw new Error(`Unsupported attendance table: ${table}`);
  }

  const T = `public.${table}`;

  const upsert = `
    INSERT INTO ${T}
  (
    attendance_date, punch_in, punch_out, total_hours, expected_hours,
    created_at, updated_at, emp_id,
    late_arrival, is_late_arrived, early_go, is_early_gone, status_id, shift_id,
    is_regularized, regularization_id, regularized_at, regularized_by
  )
  SELECT
    attendance_date, punch_in, punch_out, total_hours, expected_hours,
    CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata',
    CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata',
    emp_id,
    late_arrival, is_late_arrived, early_go, is_early_gone, status_id, shift_id,
    FALSE, NULL, NULL, NULL
  FROM calculated
  ON CONFLICT (emp_id, attendance_date) WHERE is_current = TRUE
  DO UPDATE SET
    punch_in = EXCLUDED.punch_in,
    punch_out = EXCLUDED.punch_out,
    total_hours = EXCLUDED.total_hours,
    expected_hours = EXCLUDED.expected_hours,
    late_arrival = EXCLUDED.late_arrival,
    is_late_arrived = EXCLUDED.is_late_arrived,
    early_go = EXCLUDED.early_go,
    is_early_gone = EXCLUDED.is_early_gone,
    status_id = EXCLUDED.status_id,
    shift_id = EXCLUDED.shift_id,
    updated_at = CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata'
  /* HR-regularized rows are not overwritten, except to fill in the punch out
     when HR only regularized the punch in */
  WHERE ${T}.is_regularized = FALSE
     OR (
       EXCLUDED.punch_out IS NOT NULL
       AND EXCLUDED.punch_in = ${T}.punch_in
       AND ${openPunchOut(T, T)}
     )
`;

  const priorStateCte = notify
    ? `
prior_state AS
(
  SELECT
    t.emp_id,
    t.attendance_date,
    t.punch_in AS old_punch_in,
    t.punch_out AS old_punch_out
  FROM ${T} t
  JOIN target_pairs tp
    ON tp.emp_id = t.emp_id
   AND tp.attendance_date = t.attendance_date
  WHERE t.is_current = TRUE
),
`
    : "";

  const tail = notify
    ? `
,
upserted AS
(
  ${upsert}
  RETURNING *
)
SELECT
  u.emp_id,
  TRIM(COALESCE(p.pr_first_name, '') || ' ' || COALESCE(p.pr_last_name, '')) AS emp_name,
  o.or_official_email AS emp_email,
  TO_CHAR(u.attendance_date, 'DD Mon YYYY') AS date_text,
  TO_CHAR(u.attendance_date, 'FMDay') AS day_text,
  TO_CHAR(u.punch_in, 'HH12:MI AM') AS punch_in_text,
  TO_CHAR(u.punch_out, 'HH12:MI AM') AS punch_out_text,
  CASE
    WHEN u.punch_out IS NOT NULL THEN
      FLOOR(EXTRACT(EPOCH FROM u.total_hours) / 3600)::INT || 'h ' ||
      FLOOR(MOD(EXTRACT(EPOCH FROM u.total_hours)::INT, 3600) / 60)::INT || 'm'
  END AS duration_text,
  (os.old_punch_in IS NULL AND u.punch_in IS NOT NULL) AS send_punch_in,
  (os.old_punch_out IS NULL AND u.punch_out IS NOT NULL) AS send_punch_out
FROM upserted u
JOIN public.organizations o ON TRIM(o.or_emp_id) = u.emp_id
JOIN public.personal p ON p.pr_id = o.pr_id
LEFT JOIN prior_state os
  ON os.emp_id = u.emp_id
 AND os.attendance_date = u.attendance_date
WHERE (os.old_punch_in IS NULL AND u.punch_in IS NOT NULL)
   OR (os.old_punch_out IS NULL AND u.punch_out IS NOT NULL)
`
    : upsert;

  return `
WITH current_day AS
(
  SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE AS attendance_date
),

/* ---------- raw punches (IST), only recent history ---------- */
punch_data AS
(
  /* every active punch counts; identical duplicate punches collapse to one */
  SELECT
    TRIM(al.emp_id) AS emp_id,
    al.punch_time AT TIME ZONE 'Asia/Kolkata' AS punch_local,
    MAX(al.created_at) AS created_at
  FROM public.attendance_logs al
  JOIN public.organizations o
    ON TRIM(o.or_emp_id) = TRIM(al.emp_id)
   AND COALESCE(o.or_is_active, TRUE) = TRUE
  WHERE al.emp_id IS NOT NULL
    AND TRIM(al.emp_id) <> ''
    AND al.punch_time IS NOT NULL
    AND COALESCE(al.is_active, TRUE) = TRUE
    AND al.punch_time >= ('${BACKFILL_START_DATE}'::DATE - INTERVAL '1 day')
  GROUP BY TRIM(al.emp_id), al.punch_time AT TIME ZONE 'Asia/Kolkata'
),

/* every punch belongs to its own calendar date */
final_assigned_punches AS
(
  SELECT
    emp_id,
    punch_local,
    created_at,
    punch_local::DATE AS attendance_date
  FROM punch_data
),

/* drop double scans: a punch too close to the previous punch of the day */
debounced_punches AS
(
  SELECT x.emp_id, x.attendance_date, x.punch_local
  FROM
  (
    SELECT
      fap.emp_id,
      fap.attendance_date,
      fap.punch_local,
      LAG(fap.punch_local) OVER (
        PARTITION BY fap.emp_id, fap.attendance_date
        ORDER BY fap.punch_local
      ) AS prev_punch
    FROM final_assigned_punches fap
  ) x
  WHERE x.prev_punch IS NULL
     OR x.punch_local - x.prev_punch >= ${PUNCH_DEBOUNCE_SECONDS} * INTERVAL '1 second'
),

/* FIRST / LAST PUNCH: first punch = IN, last punch = OUT (a single punch has
   no OUT). The old IN/OUT pairing is disabled below. */
punch_sessions AS
(
  SELECT
    emp_id,
    attendance_date,
    MIN(punch_local) AS session_in,
    CASE WHEN COUNT(*) > 1 THEN MAX(punch_local) END AS session_out
  FROM debounced_punches
  GROUP BY emp_id, attendance_date
),

/* ---- OLD IN / OUT pairing (disabled) ----
numbered_punches AS
(
  SELECT
    emp_id,
    attendance_date,
    punch_local,
    ROW_NUMBER() OVER (
      PARTITION BY emp_id, attendance_date
      ORDER BY punch_local
    ) AS rn
  FROM debounced_punches
),

/* one row per session; session_out is NULL for a trailing (open) IN */
punch_sessions AS
(
  SELECT
    pin.emp_id,
    pin.attendance_date,
    pin.punch_local AS session_in,
    pout.punch_local AS session_out
  FROM numbered_punches pin
  LEFT JOIN numbered_punches pout
    ON pout.emp_id = pin.emp_id
   AND pout.attendance_date = pin.attendance_date
   AND pout.rn = pin.rn + 1
  WHERE pin.rn % 2 = 1
),
*/

/* ---------- which (employee, date) rows need recalculation ---------- */
stale_pairs AS
(
  SELECT DISTINCT fap.emp_id, fap.attendance_date
  FROM final_assigned_punches fap
  WHERE NOT EXISTS
  (
    SELECT 1 FROM ${T} t
    WHERE t.is_current = TRUE
      AND t.emp_id = fap.emp_id
      AND t.attendance_date = fap.attendance_date
      AND t.updated_at >= fap.created_at + INTERVAL '5 minutes'
  )
),

/* punch-in / punch-out as they are right now, per employee and date
   (must use the same pairing as the "punches" CTE below) */
punch_summary AS
(
  SELECT
    emp_id,
    attendance_date,
    MIN(session_in) AS p_in,
    MAX(session_out) AS p_out
  FROM punch_sessions
  GROUP BY emp_id, attendance_date
),

/* ANY date (past or present) whose saved punch-in/out no longer matches the
   active punches: new punch, backdated punch, deactivated punch, etc. */
mismatch_pairs AS
(
  SELECT t.emp_id, t.attendance_date
  FROM ${T} t
  LEFT JOIN punch_summary ps
    ON ps.emp_id = t.emp_id
   AND ps.attendance_date = t.attendance_date
  WHERE (t.is_regularized = FALSE OR ${openPunchOut("t", T)})
    AND t.is_current = TRUE
    AND t.attendance_date >= '${BACKFILL_START_DATE}'::DATE
    AND (
      t.punch_in IS DISTINCT FROM ps.p_in
      OR t.punch_out IS DISTINCT FROM ps.p_out
    )
),

/* roster / shift / shift-day / break edited after the row was calculated */
changed_roster_pairs AS
(
  SELECT DISTINCT t.emp_id, t.attendance_date
  FROM ${T} t
  JOIN public.organizations o ON TRIM(o.or_emp_id) = t.emp_id
  JOIN public.employee_shift_roster r
    ON r.esr_pr_id = o.pr_id
   AND r.esr_isactive = TRUE
   AND r.esr_effective_from <= t.attendance_date
   AND (r.esr_effective_to IS NULL OR r.esr_effective_to >= t.attendance_date)
  LEFT JOIN public.shift_master sm ON sm.sm_shift_id = r.esr_shift_id
  LEFT JOIN public.shift_master_days smd
    ON smd.smd_shift_id = sm.sm_shift_id
   AND smd.smd_day_of_week = EXTRACT(DOW FROM t.attendance_date)::INTEGER
  WHERE t.is_current = TRUE
    AND COALESCE(o.or_is_active, TRUE) = TRUE
    AND (
      r.esr_updatedat > t.updated_at
      OR sm.sm_updatedat > t.updated_at
      OR smd.smd_updatedat > t.updated_at
      OR EXISTS (
        SELECT 1 FROM public.shift_master_breaks sb
        WHERE sb.smb_shift_id = r.esr_shift_id
          AND sb.smb_updatedat > t.updated_at
      )
    )
),

today_pairs AS
(
  SELECT TRIM(o.or_emp_id) AS emp_id, cd.attendance_date
  FROM public.organizations o
  CROSS JOIN current_day cd
  WHERE o.or_emp_id IS NOT NULL
    AND TRIM(o.or_emp_id) <> ''
    AND COALESCE(o.or_is_active, TRUE) = TRUE
    AND (o.or_joining_date IS NULL OR o.or_joining_date <= cd.attendance_date)
    AND (o.or_leaving_date IS NULL OR o.or_leaving_date >= cd.attendance_date)
),
/* leave approved, cancelled or edited after the row was calculated */
changed_leave_pairs AS
(
  SELECT t.emp_id, t.attendance_date
  FROM ${T} t
  JOIN public.organizations o ON TRIM(o.or_emp_id) = t.emp_id
  JOIN public.leave_requests lr
    ON lr.lr_pr_id = o.pr_id
   AND t.attendance_date BETWEEN lr.lr_from_date AND lr.lr_to_date
  WHERE t.is_regularized = FALSE
    AND t.is_current = TRUE
    AND lr.lr_updated_at::timestamptz AT TIME ZONE 'Asia/Kolkata' > t.updated_at
),
backfill_pairs AS
(
  SELECT TRIM(o.or_emp_id) AS emp_id, d.attendance_date
  FROM
  (
    SELECT generate_series(
      '${BACKFILL_START_DATE}'::DATE,
      (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE,
      INTERVAL '1 day'
    )::DATE AS attendance_date
  ) d
  CROSS JOIN public.organizations o
  WHERE o.or_emp_id IS NOT NULL
    AND TRIM(o.or_emp_id) <> ''
    AND COALESCE(o.or_is_active, TRUE) = TRUE
    AND (o.or_joining_date IS NULL OR o.or_joining_date <= d.attendance_date)
    AND (o.or_leaving_date IS NULL OR o.or_leaving_date >= d.attendance_date)
    AND NOT EXISTS
    (
      SELECT 1 FROM ${T} t
      WHERE t.is_current = TRUE
        AND t.emp_id = TRIM(o.or_emp_id)
        AND t.attendance_date = d.attendance_date
    )
),

/* last 3 days are always recalculated: catches punches that were committed
   after a previous run, which timestamp-based stale detection can miss */
recent_pairs AS
(
  SELECT TRIM(o.or_emp_id) AS emp_id, d.attendance_date
  FROM public.organizations o
  CROSS JOIN current_day cd
  CROSS JOIN LATERAL
  (
    SELECT g::DATE AS attendance_date
    FROM generate_series(
      cd.attendance_date - 2,
      cd.attendance_date,
      INTERVAL '1 day'
    ) g
  ) d
  WHERE o.or_emp_id IS NOT NULL
    AND TRIM(o.or_emp_id) <> ''
    AND COALESCE(o.or_is_active, TRUE) = TRUE
),

target_pairs AS
(
  SELECT emp_id, attendance_date FROM stale_pairs
  UNION
  SELECT emp_id, attendance_date FROM mismatch_pairs
  UNION
  SELECT emp_id, attendance_date FROM changed_roster_pairs
  UNION
  SELECT emp_id, attendance_date FROM changed_leave_pairs
  UNION
  SELECT emp_id, attendance_date FROM recent_pairs
  UNION
  SELECT emp_id, attendance_date FROM today_pairs
  UNION
  SELECT emp_id, attendance_date FROM backfill_pairs
),

distinct_target_dates AS
(
  SELECT DISTINCT attendance_date FROM target_pairs
),

${priorStateCte}

employees AS
(
  SELECT DISTINCT tp.emp_id, tp.attendance_date, o.pr_id
  FROM target_pairs tp
  JOIN public.organizations o ON TRIM(o.or_emp_id) = tp.emp_id
  WHERE COALESCE(o.or_is_active, TRUE) = TRUE
    AND (o.or_joining_date IS NULL OR o.or_joining_date <= tp.attendance_date)
    AND (o.or_leaving_date IS NULL OR o.or_leaving_date >= tp.attendance_date)
),

/* ---------- the shift rule actually used for each employee/date ---------- */
employee_shift AS
(
  SELECT
    e.emp_id,
    e.attendance_date,
    e.pr_id,
    ${shiftColumns},
    smd.smd_attendance_status_id,
    smd.smd_day_of_week,
    smd.smd_day_name
  FROM employees e
  ${rosterLateral("e.pr_id", "e.attendance_date")}
  ${defaultsLateral("e.attendance_date")}
  LEFT JOIN public.shift_master_days smd
    ON smd.smd_shift_id = sm.sm_shift_id
   AND smd.smd_day_of_week = EXTRACT(DOW FROM e.attendance_date)::INTEGER
   AND smd.smd_isactive = TRUE
),

shift_rule AS
(
  SELECT
    es.*,
    es.attendance_date + es.sm_start_time AS expected_start,
    es.attendance_date
      + CASE WHEN es.sm_is_overnight THEN INTERVAL '1 day' ELSE INTERVAL '0' END
      + es.sm_end_time AS expected_end
  FROM employee_shift es
),

holiday_info AS
(
  SELECT d.attendance_date, h.holiday_id
  FROM distinct_target_dates d
  LEFT JOIN LATERAL
  (
    SELECT h2.holiday_id
    FROM public.holidays h2
    WHERE h2.holiday_date = d.attendance_date
      AND COALESCE(h2.is_active, TRUE) = TRUE
    ORDER BY h2.holiday_id
    LIMIT 1
  ) h ON TRUE
),

statuses AS
(
  SELECT
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'present')        AS present_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'half day')       AS half_day_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'short attendance') AS short_attendance_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'single punch')   AS single_punch_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'holiday')        AS holiday_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'weekly off')     AS weekly_off_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'absent')         AS absent_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'leave')          AS leave_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'unpaid leave')   AS unpaid_leave_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'half day leave') AS half_day_leave_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'irregular punch') AS irregular_punch_id
  FROM public.attendence_status
  WHERE is_active = TRUE
),

/* worked time of every COMPLETED session
   = out - in - overlapping UNPAID breaks of the assigned shift */
session_work AS
(
  SELECT
    ps.emp_id,
    ps.attendance_date,
    GREATEST(
      INTERVAL '0',
      ps.session_out - ps.session_in - COALESCE(breaks.duration, INTERVAL '0')
    ) AS worked
  FROM punch_sessions ps
  JOIN shift_rule sr
    ON sr.emp_id = ps.emp_id
   AND sr.attendance_date = ps.attendance_date
  LEFT JOIN LATERAL
  (
    SELECT COALESCE(
      SUM(GREATEST(0, EXTRACT(EPOCH FROM (
        LEAST(ps.session_out, bt.break_end) - GREATEST(ps.session_in, bt.break_start)
      )))) * INTERVAL '1 second',
      INTERVAL '0'
    ) AS duration
    FROM public.shift_master_breaks b
    CROSS JOIN LATERAL
    (
      SELECT
        sr.attendance_date + b.smb_start_time
          + CASE WHEN sr.sm_is_overnight AND b.smb_start_time < sr.sm_start_time
                 THEN INTERVAL '1 day' ELSE INTERVAL '0' END AS break_start,
        sr.attendance_date + b.smb_end_time
          + CASE WHEN sr.sm_is_overnight
                  AND (b.smb_end_time <= b.smb_start_time OR b.smb_end_time < sr.sm_start_time)
                 THEN INTERVAL '1 day' ELSE INTERVAL '0' END AS break_end
    ) bt
    WHERE b.smb_shift_id = sr.esr_shift_id
      AND COALESCE(b.smb_isactive, TRUE) = TRUE
      AND COALESCE(b.smb_is_paid, TRUE) = FALSE
      AND ps.session_in < bt.break_end
      AND ps.session_out > bt.break_start
  ) breaks ON TRUE
  WHERE ps.session_out IS NOT NULL
),

punches AS
(
  SELECT
    sr.emp_id,
    sr.attendance_date,
    MIN(ps.session_in) AS punch_in,
    MAX(ps.session_out) AS punch_out,
    BOOL_OR(ps.session_in IS NOT NULL AND ps.session_out IS NULL) AS has_open_session
  FROM shift_rule sr
  LEFT JOIN punch_sessions ps
    ON ps.emp_id = sr.emp_id
   AND ps.attendance_date = sr.attendance_date
  GROUP BY sr.emp_id, sr.attendance_date
),

/* total worked time of the day = sum of its completed sessions */
work_duration AS
(
  SELECT
    p.*,
    COALESCE(sw.total_worked, INTERVAL '0') AS work_duration
  FROM punches p
  LEFT JOIN
  (
    SELECT emp_id, attendance_date, SUM(worked) AS total_worked
    FROM session_work
    GROUP BY emp_id, attendance_date
  ) sw
    ON sw.emp_id = p.emp_id
   AND sw.attendance_date = p.attendance_date
),

/* approved leave: leave type code LWP = Unpaid Leave, any other = Leave */
leave_info AS
(
  SELECT
    e.emp_id,
    e.attendance_date,
    MAX(lr.lr_leave_request_id) FILTER (
      WHERE COALESCE(UPPER(TRIM(lt.lt_leave_type_code)), '') <> 'LWP' AND COALESCE(lr.lr_is_half_day, FALSE) = FALSE
    ) AS paid_leave_request_id,
    MAX(lr.lr_leave_request_id) FILTER (
      WHERE UPPER(TRIM(lt.lt_leave_type_code)) = 'LWP' AND COALESCE(lr.lr_is_half_day, FALSE) = FALSE
    ) AS unpaid_leave_request_id,
    BOOL_OR(COALESCE(lr.lr_is_half_day, FALSE)) AS is_half_day_leave,
    MAX(lr.lr_half_day) FILTER (WHERE lr.lr_is_half_day = TRUE) AS half_day_part
  FROM employees e
  JOIN public.leave_requests lr
    ON lr.lr_pr_id = e.pr_id
   AND e.attendance_date BETWEEN lr.lr_from_date AND lr.lr_to_date
   AND lr.lr_status_id = 2
  LEFT JOIN public.leave_types lt
    ON lt.lt_leave_type_id = lr.lr_leave_type_id
  GROUP BY e.emp_id, e.attendance_date
),

/* one row per employee/date describing what kind of day it is */
day_kind AS
(
  SELECT
    p.emp_id,
    p.attendance_date,
    COALESCE(
      h.holiday_id IS NOT NULL OR sr.smd_attendance_status_id = sid.holiday_id,
      FALSE
    ) AS is_holiday,
    COALESCE(
      sr.smd_attendance_status_id = sid.weekly_off_id
      OR (sr.esr_shift_id IS NULL AND sr.default_is_working_day = FALSE),
      FALSE
    ) AS is_weekly_off,
    (li.paid_leave_request_id IS NOT NULL) AS is_paid_leave,
    (li.unpaid_leave_request_id IS NOT NULL) AS is_unpaid_leave,
    COALESCE(li.is_half_day_leave, FALSE) AS is_half_day_leave,
    li.half_day_part
  FROM work_duration p
  LEFT JOIN shift_rule sr
    ON sr.emp_id = p.emp_id
   AND sr.attendance_date = p.attendance_date
  CROSS JOIN statuses sid
  LEFT JOIN holiday_info h ON h.attendance_date = p.attendance_date
  LEFT JOIN leave_info li
    ON li.emp_id = p.emp_id
   AND li.attendance_date = p.attendance_date
),

calculated AS
(
  SELECT
    p.emp_id,
    p.attendance_date,
    p.punch_in,
    p.punch_out,

    CASE
      WHEN p.punch_in IS NULL OR p.punch_out IS NULL THEN INTERVAL '0'
      ELSE p.work_duration
    END AS total_hours,

    CASE
      WHEN dk.is_holiday OR dk.is_weekly_off THEN INTERVAL '0'
      WHEN sr.sm_expected_hours IS NULL THEN INTERVAL '0'
      WHEN dk.is_half_day_leave THEN sr.sm_expected_hours * INTERVAL '30 minutes'
      ELSE sr.sm_expected_hours * INTERVAL '1 hour'
    END AS expected_hours,

    CASE
      WHEN p.punch_in IS NULL THEN 0
      WHEN ${EXCLUDED_DAY} THEN 0
      WHEN dk.half_day_part = 'FIRST_HALF' THEN 0
      WHEN sr.expected_start IS NULL THEN 0
      ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (p.punch_in - sr.expected_start)) / 60)::INTEGER)
    END AS late_arrival,

    CASE
      WHEN p.punch_in IS NULL THEN FALSE
      WHEN ${EXCLUDED_DAY} THEN FALSE
      WHEN dk.half_day_part = 'FIRST_HALF' THEN FALSE
      WHEN sr.expected_start IS NULL THEN FALSE
      WHEN p.punch_in >
           (sr.expected_start + MAKE_INTERVAL(mins => COALESCE(sr.sm_grace_in_minutes, 0)))
        THEN TRUE
      ELSE FALSE
    END AS is_late_arrived,

    /* early go is judged on the last OUT, so it is not set while the
       employee is back inside (open session) */
    CASE
      WHEN p.punch_out IS NULL THEN 0
      WHEN p.has_open_session THEN 0
      WHEN ${EXCLUDED_DAY} THEN 0
      WHEN dk.half_day_part = 'SECOND_HALF' THEN 0
      WHEN sr.expected_end IS NULL THEN 0
      WHEN p.punch_out >= sr.expected_end THEN 0
      ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (sr.expected_end - p.punch_out)) / 60)::INTEGER)
    END AS early_go,

    CASE
      WHEN p.punch_out IS NULL THEN FALSE
      WHEN p.has_open_session THEN FALSE
      WHEN ${EXCLUDED_DAY} THEN FALSE
      WHEN dk.half_day_part = 'SECOND_HALF' THEN FALSE
      WHEN sr.expected_end IS NULL THEN FALSE
      WHEN p.punch_out <
           (sr.expected_end - MAKE_INTERVAL(mins => COALESCE(sr.sm_early_go_minutes, ${EARLY_GO_THRESHOLD_MINUTES})))
        THEN TRUE
      ELSE FALSE
    END AS is_early_gone,

    CASE
      WHEN dk.is_holiday THEN sid.holiday_id
      WHEN dk.is_weekly_off THEN sid.weekly_off_id
      /* Half-day leave stays visible as the status even with both punches. */
      WHEN dk.is_half_day_leave
       AND p.punch_in IS NOT NULL
       AND p.punch_out IS NOT NULL THEN sid.half_day_leave_id
      /* Full-day leave is applied only when there are no punches. */
      WHEN p.punch_in IS NULL AND dk.is_paid_leave THEN sid.leave_id
      WHEN p.punch_in IS NULL AND dk.is_unpaid_leave
        THEN COALESCE(sid.unpaid_leave_id, sid.leave_id)
      WHEN p.punch_in IS NULL AND dk.is_half_day_leave THEN sid.half_day_leave_id
      WHEN p.punch_in IS NULL THEN sid.absent_id
      /* irregular punch: first punch > 100 min before shift start, or last
         punch > 100 min after shift end (also when there is only a punch in).
         Skipped if the "Irregular Punch" status row does not exist. */
      WHEN sid.irregular_punch_id IS NOT NULL
       AND (
         (sr.expected_start IS NOT NULL
           AND p.punch_in < sr.expected_start - MAKE_INTERVAL(mins => ${IRREGULAR_PUNCH_MINUTES}))
         OR (p.punch_out IS NOT NULL AND sr.expected_end IS NOT NULL
           AND p.punch_out > sr.expected_end + MAKE_INTERVAL(mins => ${IRREGULAR_PUNCH_MINUTES}))
       )
        THEN sid.irregular_punch_id
      /* no completed IN -> OUT session yet (only one punch) */
      WHEN p.punch_out IS NULL THEN sid.single_punch_id
      /* at least one completed session: worked hours decide */
      WHEN sr.sm_expected_hours IS NULL OR sr.sm_expected_hours <= 0
        THEN sid.present_id
      WHEN (EXTRACT(EPOCH FROM p.work_duration) / 3600) >=
           (sr.sm_expected_hours
             - (COALESCE(sr.sm_grace_in_minutes, 0)
                + COALESCE(sr.sm_grace_out_minutes, 0)) / 60.0)
        THEN sid.present_id
      WHEN (EXTRACT(EPOCH FROM p.work_duration) / 3600) >=
           COALESCE(sr.sm_half_day_hours, sr.sm_expected_hours / 2.0)
        THEN sid.half_day_id
      ELSE sid.short_attendance_id
    END AS status_id,

    sr.esr_shift_id AS shift_id

  FROM work_duration p
  LEFT JOIN shift_rule sr
    ON sr.emp_id = p.emp_id
   AND sr.attendance_date = p.attendance_date
  JOIN day_kind dk
    ON dk.emp_id = p.emp_id
   AND dk.attendance_date = p.attendance_date
  CROSS JOIN statuses sid
)
${tail};
`;
}


module.exports = {
  buildAttendanceQuery,
  BACKFILL_START_DATE,
  rosterLateral,
  defaultsLateral,
  shiftColumns,
};
