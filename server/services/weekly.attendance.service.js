const BACKFILL_START_DATE =
  process.env.ATTENDANCE_BACKFILL_START_DATE || "2025-07-01";

async function generateWeeklyAttendance(client) {
  const query = `
WITH stale_pairs AS
(
  SELECT DISTINCT
    TRIM(al.emp_id) AS emp_id,
    d.attendance_date

  FROM public.attendance_logs al

  CROSS JOIN LATERAL
  (
    VALUES
      ((al.punch_time AT TIME ZONE 'Asia/Kolkata')::DATE),
      (((al.punch_time AT TIME ZONE 'Asia/Kolkata')::DATE - 1))
  ) d(attendance_date)

  WHERE al.emp_id IS NOT NULL
    AND TRIM(al.emp_id) <> ''
    AND al.punch_time IS NOT NULL

    AND NOT EXISTS
    (
      SELECT 1
      FROM public.weekly_attendance da
      WHERE da.emp_id = TRIM(al.emp_id)
        AND da.attendance_date = d.attendance_date
        AND da.updated_at >= al.created_at
    )
),

today_pairs AS
(
  SELECT
    TRIM(o.or_emp_id) AS emp_id,
    (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
      AS attendance_date

  FROM public.organizations o

  WHERE o.or_emp_id IS NOT NULL
    AND TRIM(o.or_emp_id) <> ''
    AND COALESCE(o.or_is_active, TRUE) = TRUE

    AND (
      o.or_joining_date IS NULL
      OR o.or_joining_date <=
         (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
    )

    AND (
      o.or_leaving_date IS NULL
      OR o.or_leaving_date >=
         (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
    )
),

backfill_pairs AS
(
  SELECT
    TRIM(o.or_emp_id) AS emp_id,
    d.attendance_date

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

    AND (
      o.or_joining_date IS NULL
      OR o.or_joining_date <= d.attendance_date
    )

    AND (
      o.or_leaving_date IS NULL
      OR o.or_leaving_date >= d.attendance_date
    )

    AND NOT EXISTS
    (
      SELECT 1
      FROM public.weekly_attendance da
      WHERE da.emp_id = TRIM(o.or_emp_id)
        AND da.attendance_date = d.attendance_date
    )
),

target_pairs AS
(
  SELECT emp_id, attendance_date FROM stale_pairs
  UNION
  SELECT emp_id, attendance_date FROM today_pairs
  UNION
  SELECT emp_id, attendance_date FROM backfill_pairs
),

distinct_target_dates AS
(
  SELECT DISTINCT attendance_date
  FROM target_pairs
),

active_setting AS
(
  SELECT
    s.id,
    s.office_start_time,
    s.office_end_time,
    s.grace_period_minutes,
    s.half_day_after_minutes,
    s.early_go_minutes
  FROM public.attendance_settings s
  WHERE s.is_active = TRUE
  ORDER BY s.id DESC
  LIMIT 1
),

statuses AS
(
  SELECT
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'present')    AS present_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'working')    AS working_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'half day')   AS half_day_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'holiday')    AS holiday_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'weekly off') AS weekly_off_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'absent')     AS absent_id,
    MAX(id) FILTER (WHERE LOWER(TRIM(status_name)) = 'leave')      AS leave_id
  FROM public.attendence_status
  WHERE is_active = TRUE
),

holiday_info AS
(
  SELECT
    d.attendance_date,
    h.holiday_id,
    h.holiday_name,
    h.is_paid,
    h.remarks
  FROM distinct_target_dates d

  LEFT JOIN LATERAL
  (
    SELECT
      h2.holiday_id,
      h2.holiday_name,
      h2.is_paid,
      h2.remarks
    FROM public.holidays h2
    WHERE h2.holiday_date = d.attendance_date
      AND COALESCE(h2.is_active, TRUE) = TRUE
    ORDER BY h2.holiday_id
    LIMIT 1
  ) h ON TRUE
),

employees AS
(
  SELECT DISTINCT
    tp.emp_id,
    tp.attendance_date,
    o.pr_id
  FROM target_pairs tp

  JOIN public.organizations o
    ON TRIM(o.or_emp_id) = tp.emp_id

  WHERE COALESCE(o.or_is_active, TRUE) = TRUE
    AND (
      o.or_joining_date IS NULL
      OR o.or_joining_date <= tp.attendance_date
    )
    AND (
      o.or_leaving_date IS NULL
      OR o.or_leaving_date >= tp.attendance_date
    )
),

punch_data AS
(
  SELECT
    TRIM(al.emp_id) AS emp_id,
    al.punch_time AT TIME ZONE 'Asia/Kolkata' AS punch_local
  FROM public.attendance_logs al
  WHERE al.emp_id IS NOT NULL
    AND TRIM(al.emp_id) <> ''
    AND al.punch_time IS NOT NULL
    AND al.is_active = TRUE
),

leave_info AS
(
  SELECT
    e.emp_id,
    e.attendance_date,
    MAX(lr.lr_leave_request_id) AS leave_request_id
  FROM employees e

  JOIN public.leave_requests lr
    ON lr.lr_pr_id = e.pr_id
   AND e.attendance_date BETWEEN lr.lr_from_date AND lr.lr_to_date
   AND lr.lr_status_id = 2

  GROUP BY
    e.emp_id,
    e.attendance_date
),

/*
  Rule resolution per employee per day.
  Shift is used only when the employee has an active roster
  entry on that date pointing to an active shift.
  Otherwise attendance_settings is used, with
  attendance_weekly_rules overriding that weekday.
*/
day_rule AS
(
  SELECT
    e.emp_id,
    e.attendance_date,

    (sm.sm_shift_id IS NOT NULL) AS has_shift,

    smd.smd_attendance_status_id AS shift_day_status_id,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN smd.smd_attendance_status_id IS DISTINCT FROM sid.weekly_off_id
      ELSE COALESCE(wr.is_working_day, TRUE)
    END AS is_working_day,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL THEN sm.sm_start_time
      ELSE COALESCE(wr.start_time, s.office_start_time)
    END AS start_time,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL THEN sm.sm_end_time
      ELSE COALESCE(wr.end_time, s.office_end_time)
    END AS end_time,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_is_overnight, FALSE)
      ELSE FALSE
    END AS is_overnight,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_grace_in_minutes, 0)
      ELSE COALESCE(s.grace_period_minutes, 0)
    END AS grace_in_minutes,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_grace_out_minutes, 0)
      ELSE 0
    END AS grace_out_minutes,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_early_go_minutes, 0)
      ELSE COALESCE(s.early_go_minutes, 0)
    END AS early_go_minutes,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL THEN sm.sm_half_day_after_minutes
      ELSE s.half_day_after_minutes
    END AS half_day_after_minutes,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL THEN sm.sm_half_day_hours
      ELSE wr.half_day_hours
    END AS half_day_hours,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL THEN sm.sm_expected_hours
    END AS shift_expected_hours,

    CASE
      WHEN sm.sm_shift_id IS NULL THEN wr.full_day_hours
    END AS settings_expected_hours

  FROM employees e

  CROSS JOIN statuses sid

  LEFT JOIN LATERAL
  (
    SELECT ro.esr_shift_id
    FROM public.employee_shift_roster ro
    WHERE ro.esr_pr_id = e.pr_id
      AND ro.esr_isactive = TRUE
      AND ro.esr_effective_from <= e.attendance_date
      AND (
        ro.esr_effective_to IS NULL
        OR ro.esr_effective_to >= e.attendance_date
      )
    ORDER BY
      ro.esr_effective_from DESC,
      ro.esr_roster_id DESC
    LIMIT 1
  ) ro ON TRUE

  LEFT JOIN public.shift_master sm
    ON sm.sm_shift_id = ro.esr_shift_id
   AND sm.sm_isactive = TRUE

  LEFT JOIN public.shift_master_days smd
    ON smd.smd_shift_id = sm.sm_shift_id
   AND smd.smd_day_of_week = EXTRACT(DOW FROM e.attendance_date)::INTEGER
   AND smd.smd_isactive = TRUE

  LEFT JOIN active_setting s ON TRUE

  LEFT JOIN public.attendance_weekly_rules wr
    ON wr.attendance_setting_id = s.id
   AND wr.day_of_week = EXTRACT(ISODOW FROM e.attendance_date)::INTEGER
),

day_times AS
(
  SELECT
    dr.*,

    dr.attendance_date + dr.start_time AS expected_start,

    dr.attendance_date
      + CASE WHEN dr.is_overnight THEN INTERVAL '1 day' ELSE INTERVAL '0' END
      + dr.end_time AS expected_end

  FROM day_rule dr
),

day_window AS
(
  SELECT
    dt.*,

    CASE
      WHEN dt.has_shift
        THEN dt.expected_start - MAKE_INTERVAL(mins => dt.grace_in_minutes)
      ELSE dt.attendance_date::TIMESTAMP
    END AS window_start,

    CASE
      WHEN dt.has_shift
        THEN dt.expected_end + MAKE_INTERVAL(mins => dt.grace_out_minutes)
      ELSE (dt.attendance_date + 1)::TIMESTAMP
    END AS window_end,

    CASE
      WHEN dt.has_shift AND dt.shift_expected_hours IS NOT NULL
        THEN dt.shift_expected_hours * INTERVAL '1 hour'
      WHEN NOT dt.has_shift AND dt.settings_expected_hours IS NOT NULL
        THEN dt.settings_expected_hours * INTERVAL '1 hour'
      ELSE dt.expected_end - dt.expected_start
    END AS expected_interval

  FROM day_times dt
),

punches AS
(
  SELECT
    dw.emp_id,
    dw.attendance_date,

    MIN(pd.punch_local) AS punch_in,

    CASE
      WHEN MIN(pd.punch_local) IS NULL THEN NULL
      WHEN MIN(pd.punch_local) = MAX(pd.punch_local) THEN NULL
      ELSE MAX(pd.punch_local)
    END AS punch_out

  FROM day_window dw

  LEFT JOIN punch_data pd
    ON pd.emp_id = dw.emp_id
   AND pd.punch_local >= dw.window_start
   AND pd.punch_local <  dw.window_end

  GROUP BY
    dw.emp_id,
    dw.attendance_date
),

calculated AS
(
  SELECT
    p.emp_id,
    p.attendance_date,

    p.punch_in,
    p.punch_out,

    CASE
      WHEN p.punch_in IS NULL THEN INTERVAL '0'
      WHEN p.punch_out IS NULL THEN INTERVAL '0'
      ELSE p.punch_out - p.punch_in
    END AS total_hours,

    CASE
      WHEN h.holiday_id IS NOT NULL THEN INTERVAL '0'
      WHEN dw.is_working_day = FALSE THEN INTERVAL '0'
      ELSE COALESCE(dw.expected_interval, INTERVAL '0')
    END AS expected_hours,

    CASE
      WHEN p.punch_in IS NULL THEN 0
      WHEN h.holiday_id IS NOT NULL THEN 0
      WHEN dw.is_working_day = FALSE THEN 0
      WHEN li.leave_request_id IS NOT NULL THEN 0
      WHEN dw.expected_start IS NULL THEN 0
      WHEN p.punch_in <= dw.expected_start THEN 0
      ELSE GREATEST(
        0,
        FLOOR(
          EXTRACT(EPOCH FROM (p.punch_in - dw.expected_start)) / 60
        )::INTEGER
      )
    END AS late_arrival,

    CASE
      WHEN p.punch_in IS NULL THEN FALSE
      WHEN h.holiday_id IS NOT NULL THEN FALSE
      WHEN dw.is_working_day = FALSE THEN FALSE
      WHEN li.leave_request_id IS NOT NULL THEN FALSE
      WHEN dw.expected_start IS NULL THEN FALSE
      WHEN p.punch_in > (
        dw.expected_start
        + MAKE_INTERVAL(mins => dw.grace_in_minutes)
      ) THEN TRUE
      ELSE FALSE
    END AS is_late_arrived,

    CASE
      WHEN p.punch_out IS NULL THEN 0
      WHEN h.holiday_id IS NOT NULL THEN 0
      WHEN dw.is_working_day = FALSE THEN 0
      WHEN li.leave_request_id IS NOT NULL THEN 0
      WHEN dw.expected_end IS NULL THEN 0
      WHEN p.punch_out >= dw.expected_end THEN 0
      ELSE GREATEST(
        0,
        FLOOR(
          EXTRACT(EPOCH FROM (dw.expected_end - p.punch_out)) / 60
        )::INTEGER
      )
    END AS early_go,

    CASE
      WHEN p.punch_out IS NULL THEN FALSE
      WHEN h.holiday_id IS NOT NULL THEN FALSE
      WHEN dw.is_working_day = FALSE THEN FALSE
      WHEN li.leave_request_id IS NOT NULL THEN FALSE
      WHEN dw.expected_end IS NULL THEN FALSE
      WHEN p.punch_out < (
        dw.expected_end
        - MAKE_INTERVAL(mins => dw.early_go_minutes)
      ) THEN TRUE
      ELSE FALSE
    END AS is_early_gone,

    /*
      Status is decided by worked hours only.
      Late arrival does not change status; it is still
      reported in late_arrival / is_late_arrived.
    */
    CASE
      WHEN h.holiday_id IS NOT NULL THEN sid.holiday_id
      WHEN dw.is_working_day = FALSE THEN sid.weekly_off_id
      WHEN li.leave_request_id IS NOT NULL THEN sid.leave_id
      WHEN dw.has_shift AND dw.shift_day_status_id = sid.holiday_id THEN sid.holiday_id
      WHEN dw.has_shift AND dw.shift_day_status_id = sid.leave_id THEN sid.leave_id
      WHEN p.punch_in IS NULL THEN sid.absent_id
      WHEN p.punch_out IS NULL THEN sid.working_id
      WHEN dw.half_day_hours IS NOT NULL
           AND (p.punch_out - p.punch_in) < (dw.half_day_hours * INTERVAL '1 hour')
        THEN sid.half_day_id
      ELSE sid.present_id
    END AS status_id

  FROM punches p

  JOIN day_window dw
    ON dw.emp_id = p.emp_id
   AND dw.attendance_date = p.attendance_date

  CROSS JOIN statuses sid

  LEFT JOIN holiday_info h
    ON h.attendance_date = p.attendance_date

  LEFT JOIN leave_info li
    ON li.emp_id = p.emp_id
   AND li.attendance_date = p.attendance_date
)

INSERT INTO public.weekly_attendance
(
  attendance_date,
  punch_in,
  punch_out,
  total_hours,
  expected_hours,
  created_at,
  updated_at,
  emp_id,
  late_arrival,
  is_late_arrived,
  early_go,
  is_early_gone,
  status_id,
  is_regularized,
  regularization_id,
  regularized_at,
  regularized_by
)

SELECT
  attendance_date,
  punch_in,
  punch_out,
  total_hours,
  expected_hours,

  CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata',
  CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata',

  emp_id,
  late_arrival,
  is_late_arrived,
  early_go,
  is_early_gone,
  status_id,

  FALSE,
  NULL,
  NULL,
  NULL

FROM calculated

ON CONFLICT (emp_id, attendance_date)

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
  updated_at = CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata'

WHERE weekly_attendance.is_regularized = FALSE;
`;

  const result = await client.query(query);

  return {
    touched: result.rowCount,
  };
}

module.exports = {
  generateWeeklyAttendance,
};