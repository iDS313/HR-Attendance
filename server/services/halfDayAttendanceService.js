const { QueryTypes } = require('sequelize');
const { sequelize } = require('../db/SequelizeDB');

const BACKFILL_START_DATE = process.env.ATTENDANCE_BACKFILL_START_DATE || '2025-07-01';
const DAILY_PK = 'id'; // primary key column of daily_attendance
// Session boundary used to identify which half was missed for a half-day row.
const HALF_DAY_SPLIT_TIME = process.env.HALF_DAY_SPLIT_TIME || '13:00';
const RECENT_MONTHS = 2; // daily cron looks back this many months
const IST_NOW = `(NOW() AT TIME ZONE 'Asia/Kolkata')`;
const YESTERDAY = `((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE - 1)`;

/**
 * Sets (or clears) the leave request id and regularization id on every
 * half day record and sets the action status:
 * Taken = has a leave or regularization request, otherwise Pending.
 * Only rows whose values changed are updated.
 */
async function linkHalfDayRecords(transaction) {
    const [ids] = await sequelize.query(
        `SELECT
            MAX(action_status_record_id)
                FILTER (WHERE LOWER(TRIM(action_status_name)) = 'pending') AS pending_id,
            MAX(action_status_record_id)
                FILTER (WHERE LOWER(TRIM(action_status_name)) = 'request raised') AS taken_id
         FROM public.action_status`,
        { type: QueryTypes.SELECT, transaction }
    );
    if (!ids?.pending_id || !ids?.taken_id) {
        throw new Error("'Pending' / 'Request Raised' not found in action_status");
    }

    const rows = await sequelize.query(
        `UPDATE public.half_day_attendance hd
         SET half_day_attendance_leave_request_id = x.leave_id,
             half_day_attendance_regularization_id = NULL,
             half_day_attendance_action_status = x.status_id,
             half_day_attendance_is_visible = x.is_visible,
             half_day_attendance_updated_at = ${IST_NOW}
         FROM (
             SELECT h.half_day_attendance_record_id AS record_id,
                    l.leave_id,
                    CASE WHEN l.leave_id IS NOT NULL
                         THEN CAST(:takenId AS INTEGER)
                         ELSE CAST(:pendingId AS INTEGER)
                    END AS status_id,
                    COALESCE(l.leave_status, '') <> 'approved' AS is_visible
             FROM public.half_day_attendance h
             LEFT JOIN LATERAL (
                 SELECT lr.lr_leave_request_id AS leave_id,
                        LOWER(TRIM(ls.ls_leave_status_name)) AS leave_status
                 FROM public.leave_requests lr
                 JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
                 WHERE lr.lr_pr_id = h.half_day_attendance_pr_id
                   AND lr.lr_is_half_day = TRUE
                   AND h.half_day_attendance_attendance_date
                       BETWEEN lr.lr_from_date::DATE AND lr.lr_to_date::DATE
                   AND LOWER(TRIM(ls.ls_leave_status_name)) IN ('pending', 'approved')
                 ORDER BY (LOWER(TRIM(ls.ls_leave_status_name)) = 'approved') DESC,
                          lr.lr_leave_request_id DESC
                 LIMIT 1
             ) l ON TRUE
         ) x
         WHERE hd.half_day_attendance_record_id = x.record_id
           AND (hd.half_day_attendance_leave_request_id,
                hd.half_day_attendance_regularization_id,
                hd.half_day_attendance_action_status,
                hd.half_day_attendance_is_visible)
               IS DISTINCT FROM (x.leave_id, NULL, x.status_id, x.is_visible)
         RETURNING hd.half_day_attendance_record_id`,
        {
            replacements: { pendingId: ids.pending_id, takenId: ids.taken_id },
            type: QueryTypes.SELECT,
            transaction
        }
    );
    return rows.length;
}

async function refreshHalfDayRecords() {
    try {
        await linkHalfDayRecords();
    } catch (error) {
        console.error('[HALF DAY REFRESH ERROR]', error);
    }
}

/**
 * No arguments -> yesterday only. Today is never included.
 */
/** No arguments -> yesterday only. Today is never included. */
async function syncHalfDayAttendance({ fromDate = null, toDate = null } = {}) {
    return sequelize.transaction(async (transaction) => {
        const [status] = await sequelize.query(
            `SELECT MAX(id) AS id FROM public.attendence_status
             WHERE is_active = TRUE AND LOWER(TRIM(status_name)) = 'half day'`,
            { type: QueryTypes.SELECT, transaction }
        );
        if (!status?.id) throw new Error("'Half Day' status not found in attendence_status");

        const replacements = {
            fromDate, toDate, halfDayId: status.id, splitTime: HALF_DAY_SPLIT_TIME
        };
        const range = (column) => `
            ${column} >= COALESCE(CAST(:fromDate AS DATE), ${YESTERDAY})
            AND ${column} <= LEAST(COALESCE(CAST(:toDate AS DATE), ${YESTERDAY}), ${YESTERDAY})`;
        const options = { replacements, type: QueryTypes.SELECT, transaction };

        // 1. Insert / refresh Half Day rows with shift details
        const saved = await sequelize.query(
            `INSERT INTO public.half_day_attendance AS hd (
                half_day_attendance_pr_id, half_day_attendance_emp_id,
                half_day_attendance_attendance_date, half_day_attendance_daily_attendance_id,
                half_day_attendance_punch_in, half_day_attendance_punch_out,
                half_day_attendance_total_hours, half_day_attendance_expected_hours,
                half_day_attendance_half_day_session, half_day_attendance_is_active,
                half_day_attendance_created_at, half_day_attendance_updated_at,
                half_day_attendance_shift_id, half_day_attendance_shift_code,
                half_day_attendance_shift_name, half_day_attendance_shift_start,
                half_day_attendance_shift_end, half_day_attendance_day_status_id
             )
             SELECT DISTINCT ON (da.emp_id, da.attendance_date)
                o.pr_id, da.emp_id, da.attendance_date, da.${DAILY_PK},
                da.punch_in, da.punch_out, da.total_hours, da.expected_hours,
                CASE WHEN da.punch_in::TIME >= CAST(:splitTime AS TIME)
                     THEN 'First Half' ELSE 'Second Half' END,
                TRUE, ${IST_NOW}, ${IST_NOW},
                sm.sm_shift_id, sm.sm_shift_code, sm.sm_shift_name,
                sm.sm_start_time, sm.sm_end_time, smd.smd_attendance_status_id
             FROM public.daily_attendance da
             LEFT JOIN public.organizations o ON TRIM(o.or_emp_id) = da.emp_id
             LEFT JOIN LATERAL (
                 SELECT esr.esr_shift_id
                 FROM public.employee_shift_roster esr
                 WHERE esr.esr_pr_id = o.pr_id
                   AND esr.esr_isactive = TRUE
                   AND da.attendance_date >= esr.esr_effective_from
                   AND (esr.esr_effective_to IS NULL OR da.attendance_date <= esr.esr_effective_to)
                 ORDER BY (esr.esr_assignment_type = 'MANUAL') DESC,
                          esr.esr_effective_from DESC, esr.esr_roster_id DESC
                 LIMIT 1
             ) ros ON TRUE
             LEFT JOIN public.shift_master sm ON sm.sm_shift_id = ros.esr_shift_id
             LEFT JOIN public.shift_master_days smd
                    ON smd.smd_shift_id = sm.sm_shift_id
                   AND smd.smd_day_of_week = EXTRACT(DOW FROM da.attendance_date)
                   AND smd.smd_isactive = TRUE
             WHERE da.is_current = TRUE
               AND da.status_id = :halfDayId
               AND ${range('da.attendance_date')}
             ORDER BY da.emp_id, da.attendance_date, o.or_is_active DESC NULLS LAST
             ON CONFLICT (half_day_attendance_emp_id, half_day_attendance_attendance_date)
             DO UPDATE SET
                half_day_attendance_pr_id = EXCLUDED.half_day_attendance_pr_id,
                half_day_attendance_daily_attendance_id = EXCLUDED.half_day_attendance_daily_attendance_id,
                half_day_attendance_punch_in = EXCLUDED.half_day_attendance_punch_in,
                half_day_attendance_punch_out = EXCLUDED.half_day_attendance_punch_out,
                half_day_attendance_total_hours = EXCLUDED.half_day_attendance_total_hours,
                half_day_attendance_expected_hours = EXCLUDED.half_day_attendance_expected_hours,
                half_day_attendance_half_day_session = EXCLUDED.half_day_attendance_half_day_session,
                half_day_attendance_shift_id = EXCLUDED.half_day_attendance_shift_id,
                half_day_attendance_shift_code = EXCLUDED.half_day_attendance_shift_code,
                half_day_attendance_shift_name = EXCLUDED.half_day_attendance_shift_name,
                half_day_attendance_shift_start = EXCLUDED.half_day_attendance_shift_start,
                half_day_attendance_shift_end = EXCLUDED.half_day_attendance_shift_end,
                half_day_attendance_day_status_id = EXCLUDED.half_day_attendance_day_status_id,
                half_day_attendance_is_active = TRUE,
                half_day_attendance_updated_at = ${IST_NOW}
             RETURNING half_day_attendance_record_id`,
            options
        );

        // 2. Attach leave / regularization ids and set Pending / Taken
        const linked = await linkHalfDayRecords(transaction);

        // 3. Deactivate days no longer Half Day that have no request or action
        const deactivated = await sequelize.query(
            `UPDATE public.half_day_attendance hd
             SET half_day_attendance_is_active = FALSE,
                 half_day_attendance_updated_at = ${IST_NOW}
             FROM public.daily_attendance da
             WHERE da.emp_id = hd.half_day_attendance_emp_id
               AND da.attendance_date = hd.half_day_attendance_attendance_date
               AND da.is_current = TRUE
               AND da.status_id IS DISTINCT FROM :halfDayId
               AND hd.half_day_attendance_is_active = TRUE
               AND hd.half_day_attendance_leave_request_id IS NULL
               AND hd.half_day_attendance_regularization_id IS NULL
               AND ${range('hd.half_day_attendance_attendance_date')}
             RETURNING hd.half_day_attendance_record_id`,
            options
        );

        return { saved: saved.length, linked, deactivated: deactivated.length };
    });
}

const backfillHalfDayAttendance = () =>
    syncHalfDayAttendance({ fromDate: BACKFILL_START_DATE });

// Daily cron: last 2 months (up to yesterday, today is never included)
function syncRecentHalfDayAttendance() {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    ist.setUTCMonth(ist.getUTCMonth() - RECENT_MONTHS);
    return syncHalfDayAttendance({ fromDate: ist.toISOString().slice(0, 10) });
}

module.exports = {
    linkHalfDayRecords,
     refreshHalfDayRecords, 
    syncHalfDayAttendance,
    syncRecentHalfDayAttendance,
    backfillHalfDayAttendance
};
