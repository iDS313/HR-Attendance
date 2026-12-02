const BACKFILL_START_DATE =
  process.env.ATTENDANCE_BACKFILL_START_DATE || "2025-07-01";

// Outgoing grace used when an employee has no active shift.
// attendance_settings has no grace-out column, so this is configured here.
const FALLBACK_GRACE_OUT_MINUTES = Number.isFinite(
  parseInt(process.env.ATTENDANCE_FALLBACK_GRACE_OUT_MINUTES, 10)
)
  ? parseInt(process.env.ATTENDANCE_FALLBACK_GRACE_OUT_MINUTES, 10)
  : 30;

/*
 * All timestamps are IST wall-clock values stored in "timestamp without
 * time zone" columns. punch_time (timestamptz) is converted once to IST in
 * punch_data; everything after that works on IST local time.
 */
async function generateWeeklyAttendance(client) {
  const query = `
WITH current_day AS
(
  SELECT
    (
      CURRENT_TIMESTAMP
      AT TIME ZONE 'Asia/Kolkata'
    )::DATE AS attendance_date
),

/*
 * Fallback rules used when an employee has no active shift
 * for the date. Taken from the active attendance_settings row.
 */
default_settings AS
(
  SELECT
    s.office_start_time AS start_time,
    s.office_end_time   AS end_time,

    (s.office_end_time <= s.office_start_time) AS is_overnight,

    COALESCE(s.grace_period_minutes, 0) AS grace_in_minutes,
    ${FALLBACK_GRACE_OUT_MINUTES}::INTEGER AS grace_out_minutes,
    COALESCE(s.early_go_minutes, 0) AS early_go_minutes,
    s.half_day_after_minutes AS half_day_after_minutes,

    ROUND(
      (
        (
          EXTRACT(EPOCH FROM (s.office_end_time - s.office_start_time))
          +
          CASE
            WHEN s.office_end_time <= s.office_start_time
              THEN 86400
            ELSE 0
          END
        )
        / 3600.0
      )::NUMERIC,
      2
    ) AS expected_hours

  FROM public.attendance_settings s

  WHERE COALESCE(s.is_active, TRUE) = TRUE

  ORDER BY s.id DESC

  LIMIT 1
),

punch_data AS
(
  SELECT
    TRIM(al.emp_id) AS emp_id,

    al.punch_time
    AT TIME ZONE 'Asia/Kolkata'
    AS punch_local,

    al.created_at

  FROM public.attendance_logs al

  WHERE al.emp_id IS NOT NULL
    AND TRIM(al.emp_id) <> ''
    AND al.punch_time IS NOT NULL
    AND al.is_active = TRUE
),

first_punch_per_emp AS
(
  SELECT
    emp_id,

    MIN(
      punch_local::DATE
    ) AS first_punch_date

  FROM punch_data

  GROUP BY
    emp_id
),

employee_start_dates AS
(
  SELECT
    TRIM(o.or_emp_id) AS emp_id,

    GREATEST(
      COALESCE(
        o.or_joining_date,
        '${BACKFILL_START_DATE}'::DATE
      ),

      COALESCE(
        fp.first_punch_date,
        '${BACKFILL_START_DATE}'::DATE
      ),

      '${BACKFILL_START_DATE}'::DATE
    ) AS start_date,

    o.or_leaving_date

  FROM public.organizations o

  LEFT JOIN first_punch_per_emp fp
    ON fp.emp_id =
       TRIM(o.or_emp_id)

  WHERE o.or_emp_id IS NOT NULL
    AND TRIM(o.or_emp_id) <> ''
    AND COALESCE(
      o.or_is_active,
      TRUE
    ) = TRUE
),

backfill_pairs AS
(
  SELECT
    e.emp_id,
    d.attendance_date

  FROM employee_start_dates e

  CROSS JOIN LATERAL
  (
    SELECT
      generate_series(
        e.start_date,

        LEAST(
          COALESCE(
            e.or_leaving_date,
            (
              CURRENT_TIMESTAMP
              AT TIME ZONE 'Asia/Kolkata'
            )::DATE
          ),

          (
            CURRENT_TIMESTAMP
            AT TIME ZONE 'Asia/Kolkata'
          )::DATE
        ),

        INTERVAL '1 day'
      )::DATE AS attendance_date
  ) d

  WHERE d.attendance_date <=
  (
    CURRENT_TIMESTAMP
    AT TIME ZONE 'Asia/Kolkata'
  )::DATE

  AND NOT EXISTS
  (
    SELECT 1
    FROM public.weekly_attendance wa

    WHERE wa.emp_id =
          e.emp_id

      AND wa.attendance_date =
          d.attendance_date
  )
),

today_pairs AS
(
  SELECT
    TRIM(o.or_emp_id) AS emp_id,

    cd.attendance_date

  FROM public.organizations o

  CROSS JOIN current_day cd

  WHERE o.or_emp_id IS NOT NULL
    AND TRIM(o.or_emp_id) <> ''

    AND COALESCE(
      o.or_is_active,
      TRUE
    ) = TRUE

    AND
    (
      o.or_joining_date IS NULL
      OR o.or_joining_date <=
         cd.attendance_date
    )

    AND
    (
      o.or_leaving_date IS NULL
      OR o.or_leaving_date >=
         cd.attendance_date
    )
),

stale_punch_candidates AS
(
  SELECT
    pd.emp_id,
    pd.punch_local,
    pd.created_at,
    d.attendance_date

  FROM punch_data pd

  CROSS JOIN LATERAL
  (
    VALUES
      (
        pd.punch_local::DATE
      ),
      (
        (
          pd.punch_local::DATE
          - INTERVAL '1 day'
        )::DATE
      )
  ) d(attendance_date)
),

/*
 * Resolves the shift (or the settings fallback) for each
 * stale candidate so the punch window can be checked.
 */
stale_shift AS
(
  SELECT
    spc.emp_id,
    spc.attendance_date,
    spc.punch_local,
    spc.created_at,

    o.or_joining_date,
    o.or_leaving_date,
    o.or_is_active,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN sm.sm_start_time
      ELSE ds.start_time
    END AS start_time,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN sm.sm_end_time
      ELSE ds.end_time
    END AS end_time,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_is_overnight, FALSE)
      ELSE COALESCE(ds.is_overnight, FALSE)
    END AS is_overnight,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_grace_in_minutes, 0)
      ELSE ds.grace_in_minutes
    END AS grace_in_minutes,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_grace_out_minutes, 0)
      ELSE ds.grace_out_minutes
    END AS grace_out_minutes

  FROM stale_punch_candidates spc

  JOIN public.organizations o
    ON TRIM(o.or_emp_id) =
       spc.emp_id

  LEFT JOIN LATERAL
  (
    SELECT
      r.*

    FROM public.employee_shift_roster r

    WHERE r.esr_pr_id =
          o.pr_id

      AND r.esr_isactive = TRUE

      AND r.esr_effective_from <=
          spc.attendance_date

      AND
      (
        r.esr_effective_to IS NULL
        OR r.esr_effective_to >=
           spc.attendance_date
      )

    ORDER BY
      r.esr_effective_from DESC,
      r.esr_roster_id DESC

    LIMIT 1
  ) r ON TRUE

  LEFT JOIN public.shift_master sm
    ON sm.sm_shift_id =
       r.esr_shift_id

   AND sm.sm_isactive = TRUE

  LEFT JOIN default_settings ds
    ON TRUE
),

stale_resolved AS
(
  SELECT DISTINCT
    ss.emp_id,
    ss.attendance_date

  FROM stale_shift ss

  WHERE COALESCE(
    ss.or_is_active,
    TRUE
  ) = TRUE

    AND
    (
      ss.or_joining_date IS NULL
      OR ss.or_joining_date <=
         ss.attendance_date
    )

    AND
    (
      ss.or_leaving_date IS NULL
      OR ss.or_leaving_date >=
         ss.attendance_date
    )

    AND ss.start_time IS NOT NULL
    AND ss.end_time IS NOT NULL

    AND ss.punch_local BETWEEN

    (
      ss.attendance_date
      + ss.start_time
      -
      MAKE_INTERVAL(
        mins => ss.grace_in_minutes
      )
    )

    AND

    (
      CASE
        WHEN ss.is_overnight = TRUE

        THEN
          ss.attendance_date
          + INTERVAL '1 day'
          + ss.end_time

        ELSE
          ss.attendance_date
          + ss.end_time
      END
      +
      MAKE_INTERVAL(
        mins => ss.grace_out_minutes
      )
    )

    AND NOT EXISTS
    (
      SELECT 1
      FROM public.weekly_attendance wa

      WHERE wa.emp_id =
            ss.emp_id

        AND wa.attendance_date =
            ss.attendance_date

        AND wa.updated_at >=
            ss.created_at
    )
),

stale_pairs AS
(
  SELECT
    emp_id,
    attendance_date

  FROM stale_resolved
),

target_pairs AS
(
  SELECT
    emp_id,
    attendance_date
  FROM backfill_pairs

  UNION

  SELECT
    emp_id,
    attendance_date
  FROM today_pairs

  UNION

  SELECT
    emp_id,
    attendance_date
  FROM stale_pairs
),

employees AS
(
  SELECT DISTINCT
    tp.emp_id,
    tp.attendance_date,
    o.pr_id

  FROM target_pairs tp

  JOIN public.organizations o
    ON TRIM(o.or_emp_id) =
       tp.emp_id

  WHERE COALESCE(
    o.or_is_active,
    TRUE
  ) = TRUE

    AND
    (
      o.or_joining_date IS NULL
      OR o.or_joining_date <=
         tp.attendance_date
    )

    AND
    (
      o.or_leaving_date IS NULL
      OR o.or_leaving_date >=
         tp.attendance_date
    )
),

/*
 * Shift for the day. If there is no active shift, the
 * attendance_settings values are used instead.
 */
employee_shift AS
(
  SELECT
    e.emp_id,
    e.attendance_date,
    e.pr_id,

    r.esr_roster_id,
    r.esr_shift_id,
    r.esr_assignment_type,

    (sm.sm_shift_id IS NOT NULL) AS has_shift,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN sm.sm_start_time
      ELSE ds.start_time
    END AS start_time,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN sm.sm_end_time
      ELSE ds.end_time
    END AS end_time,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_is_overnight, FALSE)
      ELSE COALESCE(ds.is_overnight, FALSE)
    END AS is_overnight,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_grace_in_minutes, 0)
      ELSE ds.grace_in_minutes
    END AS grace_in_minutes,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_grace_out_minutes, 0)
      ELSE ds.grace_out_minutes
    END AS grace_out_minutes,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN COALESCE(sm.sm_early_go_minutes, 0)
      ELSE ds.early_go_minutes
    END AS early_go_minutes,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN sm.sm_half_day_after_minutes
      ELSE ds.half_day_after_minutes
    END AS half_day_after_minutes,

    -- Settings table has no half-day hours, so the fallback is NULL
    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN sm.sm_half_day_hours
      ELSE NULL
    END AS half_day_hours,

    CASE
      WHEN sm.sm_shift_id IS NOT NULL
        THEN sm.sm_expected_hours
      ELSE ds.expected_hours
    END AS expected_hours,

    smd.smd_shift_day_id,
    smd.smd_day_of_week,
    smd.smd_day_name,
    smd.smd_attendance_status_id

  FROM employees e

  LEFT JOIN LATERAL
  (
    SELECT
      r.*

    FROM public.employee_shift_roster r

    WHERE r.esr_pr_id =
          e.pr_id

      AND r.esr_isactive = TRUE

      AND r.esr_effective_from <=
          e.attendance_date

      AND
      (
        r.esr_effective_to IS NULL
        OR r.esr_effective_to >=
           e.attendance_date
      )

    ORDER BY
      r.esr_effective_from DESC,
      r.esr_roster_id DESC

    LIMIT 1
  ) r ON TRUE

  LEFT JOIN public.shift_master sm
    ON sm.sm_shift_id =
       r.esr_shift_id

   AND sm.sm_isactive = TRUE

  LEFT JOIN public.shift_master_days smd
    ON smd.smd_shift_id =
       sm.sm_shift_id

   AND smd.smd_day_of_week =
       EXTRACT(
         DOW FROM e.attendance_date
       )::INTEGER

   AND smd.smd_isactive = TRUE

  LEFT JOIN default_settings ds
    ON TRUE
),

shift_base AS
(
  SELECT
    es.emp_id,
    es.attendance_date,
    es.pr_id,

    es.esr_roster_id,
    es.esr_shift_id,
    es.has_shift,

    es.start_time,
    es.end_time,
    es.is_overnight,

    es.grace_in_minutes,
    es.grace_out_minutes,
    es.early_go_minutes,
    es.half_day_after_minutes,
    es.half_day_hours,
    es.expected_hours,

    es.smd_attendance_status_id,

    es.attendance_date
    + es.start_time
    AS expected_start,

    CASE
      WHEN es.is_overnight = TRUE

      THEN
        es.attendance_date
        + INTERVAL '1 day'
        + es.end_time

      ELSE
        es.attendance_date
        + es.end_time
    END AS expected_end

  FROM employee_shift es
),

/*
 * Midpoint of the day's shift. A punch before the midpoint can be an
 * arrival; a punch after it can only be an exit.
 */
shift_rule AS
(
  SELECT
    sb.*,

    sb.expected_start
    + ((sb.expected_end - sb.expected_start) / 2.0)
    AS punch_midpoint

  FROM shift_base sb
),

holiday_info AS
(
  SELECT
    d.attendance_date,

    h.holiday_id,
    h.holiday_name,
    h.is_paid,
    h.remarks

  FROM
  (
    SELECT DISTINCT
      attendance_date
    FROM target_pairs
  ) d

  LEFT JOIN LATERAL
  (
    SELECT
      h2.holiday_id,
      h2.holiday_name,
      h2.is_paid,
      h2.remarks

    FROM public.holidays h2

    WHERE h2.holiday_date =
          d.attendance_date

      AND COALESCE(
        h2.is_active,
        TRUE
      ) = TRUE

    ORDER BY
      h2.holiday_id

    LIMIT 1
  ) h ON TRUE
),

statuses AS
(
  SELECT
    MAX(id) FILTER
    (
      WHERE LOWER(
        TRIM(status_name)
      ) = 'present'
    ) AS present_id,

    MAX(id) FILTER
    (
      WHERE LOWER(
        TRIM(status_name)
      ) = 'working'
    ) AS working_id,

    MAX(id) FILTER
    (
      WHERE LOWER(
        TRIM(status_name)
      ) = 'half day'
    ) AS half_day_id,

    MAX(id) FILTER
    (
      WHERE LOWER(
        TRIM(status_name)
      ) = 'holiday'
    ) AS holiday_id,

    MAX(id) FILTER
    (
      WHERE LOWER(
        TRIM(status_name)
      ) = 'weekly off'
    ) AS weekly_off_id,

    MAX(id) FILTER
    (
      WHERE LOWER(
        TRIM(status_name)
      ) = 'absent'
    ) AS absent_id,

    MAX(id) FILTER
    (
      WHERE LOWER(
        TRIM(status_name)
      ) = 'leave'
    ) AS leave_id

  FROM public.attendence_status

  WHERE is_active = TRUE
),

/*
 * Punches that fall inside each day's window
 * (shift start - grace in, to shift end + grace out).
 */
punch_window AS
(
  SELECT
    sr.emp_id,
    sr.attendance_date,
    sr.punch_midpoint,
    pd.punch_local

  FROM shift_rule sr

  JOIN punch_data pd
    ON pd.emp_id =
       sr.emp_id

   AND pd.punch_local BETWEEN

   (
     sr.expected_start
     -
     MAKE_INTERVAL(
       mins => COALESCE(
         sr.grace_in_minutes,
         0
       )
     )
   )

   AND

   (
     sr.expected_end
     +
     MAKE_INTERVAL(
       mins => COALESCE(
         sr.grace_out_minutes,
         0
       )
     )
   )
),

/*
 * Arrival = first punch before the midpoint of the shift.
 * A lone punch after the midpoint is not an arrival.
 */
punch_in_calc AS
(
  SELECT
    pw.emp_id,
    pw.attendance_date,

    MIN(pw.punch_local)
      FILTER (WHERE pw.punch_local < pw.punch_midpoint)
    AS punch_in

  FROM punch_window pw

  GROUP BY
    pw.emp_id,
    pw.attendance_date
),

/*
 * Exit = last punch after the arrival (and inside the window).
 */
punch_out_calc AS
(
  SELECT
    pw.emp_id,
    pw.attendance_date,

    MAX(pw.punch_local) AS punch_out

  FROM punch_window pw

  JOIN punch_in_calc pic
    ON pic.emp_id =
       pw.emp_id

   AND pic.attendance_date =
       pw.attendance_date

  WHERE pic.punch_in IS NOT NULL
    AND pw.punch_local > pic.punch_in

  GROUP BY
    pw.emp_id,
    pw.attendance_date
),

punches AS
(
  SELECT
    sr.emp_id,
    sr.attendance_date,

    pic.punch_in,
    poc.punch_out

  FROM shift_rule sr

  LEFT JOIN punch_in_calc pic
    ON pic.emp_id =
       sr.emp_id

   AND pic.attendance_date =
       sr.attendance_date

  LEFT JOIN punch_out_calc poc
    ON poc.emp_id =
       sr.emp_id

   AND poc.attendance_date =
       sr.attendance_date
),

leave_info AS
(
  SELECT
    e.emp_id,
    e.attendance_date,

    MAX(
      lr.lr_leave_request_id
    ) AS leave_request_id

  FROM employees e

  JOIN public.organizations o
    ON TRIM(o.or_emp_id) =
       e.emp_id

  JOIN public.leave_requests lr
    ON lr.lr_pr_id =
       o.pr_id

   AND e.attendance_date BETWEEN
       lr.lr_from_date
       AND lr.lr_to_date

   AND lr.lr_status_id = 2

  GROUP BY
    e.emp_id,
    e.attendance_date
),

calculated AS
(
  SELECT
    p.emp_id,
    p.attendance_date,

    p.punch_in,
    p.punch_out,

    CASE
      WHEN p.punch_in IS NULL
        THEN INTERVAL '0'

      WHEN p.punch_out IS NULL
        THEN INTERVAL '0'

      ELSE
        p.punch_out -
        p.punch_in
    END AS total_hours,

    CASE
      WHEN h.holiday_id IS NOT NULL
        THEN INTERVAL '0'

      WHEN sr.smd_attendance_status_id =
           sid.weekly_off_id
        THEN INTERVAL '0'

      WHEN sr.expected_hours IS NULL
        THEN INTERVAL '0'

      ELSE
        sr.expected_hours *
        INTERVAL '1 hour'
    END AS expected_hours,

    CASE
      WHEN p.punch_in IS NULL
        THEN 0

      WHEN h.holiday_id IS NOT NULL
        THEN 0

      WHEN li.leave_request_id IS NOT NULL
        THEN 0

      WHEN sr.smd_attendance_status_id =
           sid.weekly_off_id
        THEN 0

      WHEN sr.expected_start IS NULL
        THEN 0

      WHEN p.punch_in <=
           sr.expected_start
        THEN 0

      ELSE
        GREATEST(
          0,
          FLOOR(
            EXTRACT(
              EPOCH FROM
              (
                p.punch_in -
                sr.expected_start
              )
            ) / 60
          )::INTEGER
        )
    END AS late_arrival,

    CASE
      WHEN p.punch_in IS NULL
        THEN FALSE

      WHEN h.holiday_id IS NOT NULL
        THEN FALSE

      WHEN li.leave_request_id IS NOT NULL
        THEN FALSE

      WHEN sr.smd_attendance_status_id =
           sid.weekly_off_id
        THEN FALSE

      WHEN sr.expected_start IS NULL
        THEN FALSE

      WHEN p.punch_in >
           (
             sr.expected_start
             +
             MAKE_INTERVAL(
               mins => COALESCE(
                 sr.grace_in_minutes,
                 0
               )
             )
           )
        THEN TRUE

      ELSE FALSE
    END AS is_late_arrived,

    CASE
      WHEN p.punch_out IS NULL
        THEN 0

      WHEN h.holiday_id IS NOT NULL
        THEN 0

      WHEN li.leave_request_id IS NOT NULL
        THEN 0

      WHEN sr.smd_attendance_status_id =
           sid.weekly_off_id
        THEN 0

      WHEN sr.expected_end IS NULL
        THEN 0

      WHEN p.punch_out >=
           sr.expected_end
        THEN 0

      ELSE
        GREATEST(
          0,
          FLOOR(
            EXTRACT(
              EPOCH FROM
              (
                sr.expected_end -
                p.punch_out
              )
            ) / 60
          )::INTEGER
        )
    END AS early_go,

    CASE
      WHEN p.punch_out IS NULL
        THEN FALSE

      WHEN h.holiday_id IS NOT NULL
        THEN FALSE

      WHEN li.leave_request_id IS NOT NULL
        THEN FALSE

      WHEN sr.smd_attendance_status_id =
           sid.weekly_off_id
        THEN FALSE

      WHEN sr.expected_end IS NULL
        THEN FALSE

      WHEN p.punch_out <
           (
             sr.expected_end
             -
             MAKE_INTERVAL(
               mins => COALESCE(
                 sr.early_go_minutes,
                 0
               )
             )
           )
        THEN TRUE

      ELSE FALSE
    END AS is_early_gone,

    CASE
      WHEN h.holiday_id IS NOT NULL
        THEN sid.holiday_id

      WHEN li.leave_request_id IS NOT NULL
        THEN sid.leave_id

      WHEN sr.smd_attendance_status_id =
           sid.weekly_off_id
        THEN sid.weekly_off_id

      WHEN sr.smd_attendance_status_id =
           sid.holiday_id
        THEN sid.holiday_id

      WHEN sr.smd_attendance_status_id =
           sid.leave_id
        THEN sid.leave_id

      WHEN p.punch_in IS NULL
        THEN sid.absent_id

      WHEN sr.half_day_after_minutes IS NOT NULL
           AND sr.expected_start IS NOT NULL
           AND p.punch_in >=
           (
             sr.expected_start
             +
             MAKE_INTERVAL(
               mins =>
               sr.half_day_after_minutes
             )
           )
        THEN sid.half_day_id

      WHEN p.punch_out IS NULL
        THEN sid.working_id

      WHEN sr.half_day_hours IS NOT NULL
           AND
           (
             EXTRACT(
               EPOCH FROM
               (
                 p.punch_out -
                 p.punch_in
               )
             ) / 3600
           )
           <
           sr.half_day_hours
        THEN sid.half_day_id

      WHEN sr.expected_hours IS NOT NULL
           AND
           (
             EXTRACT(
               EPOCH FROM
               (
                 p.punch_out -
                 p.punch_in
               )
             ) / 3600
           )
           >=
           sr.expected_hours
        THEN sid.present_id

      ELSE sid.working_id
    END AS status_id

  FROM punches p

  LEFT JOIN shift_rule sr
    ON sr.emp_id =
       p.emp_id

   AND sr.attendance_date =
       p.attendance_date

  CROSS JOIN statuses sid

  LEFT JOIN holiday_info h
    ON h.attendance_date =
       p.attendance_date

  LEFT JOIN leave_info li
    ON li.emp_id =
       p.emp_id

   AND li.attendance_date =
       p.attendance_date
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

  CURRENT_TIMESTAMP
  AT TIME ZONE 'Asia/Kolkata',

  CURRENT_TIMESTAMP
  AT TIME ZONE 'Asia/Kolkata',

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

ON CONFLICT
(
  emp_id,
  attendance_date
)

DO UPDATE SET
  punch_in =
    EXCLUDED.punch_in,

  punch_out =
    EXCLUDED.punch_out,

  total_hours =
    EXCLUDED.total_hours,

  expected_hours =
    EXCLUDED.expected_hours,

  late_arrival =
    EXCLUDED.late_arrival,

  is_late_arrived =
    EXCLUDED.is_late_arrived,

  early_go =
    EXCLUDED.early_go,

  is_early_gone =
    EXCLUDED.is_early_gone,

  status_id =
    EXCLUDED.status_id,

  updated_at =
    CURRENT_TIMESTAMP
    AT TIME ZONE 'Asia/Kolkata'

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