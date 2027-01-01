const { QueryTypes } = require('sequelize');
const { sequelize } = require('../db/SequelizeDB');

const BACKFILL_START_DATE = process.env.ATTENDANCE_BACKFILL_START_DATE || '2025-07-01';
const DAILY_PK = 'id';
const RECENT_MONTHS = 2;
const IST_NOW = `(NOW() AT TIME ZONE 'Asia/Kolkata')`;
const YESTERDAY = `((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE - 1)`;

async function getActionStatusIds(transaction) {
    const [ids] = await sequelize.query(
        `SELECT
            MAX(action_status_record_id)
                FILTER (WHERE LOWER(TRIM(action_status_name)) = 'pending') AS pending_id,

            MAX(action_status_record_id)
                FILTER (WHERE LOWER(TRIM(action_status_name)) = 'request raised') AS taken_id

         FROM public.action_status`,
        {
            type: QueryTypes.SELECT,
            transaction
        }
    );

    if (!ids?.pending_id || !ids?.taken_id) {
        throw new Error("'Pending' / 'Request Raised' not found in action_status");
    }

    return ids;
}

/**
 * Sets (or clears) the leave request id and regularization id on every
 * late/early record. Taken = has a leave or regularization request,
 * otherwise Pending. Only changed rows are updated.
 */
async function linkLateEarlyRecords(transaction) {
    const ids = await getActionStatusIds(transaction);

    const rows = await sequelize.query(
        `UPDATE public.late_early_attendance le
         SET late_early_attendance_leave_request_id = NULL,
             late_early_attendance_regularization_id = x.ar_id,
             late_early_attendance_action_status = x.status_id,
             late_early_attendance_is_visible = x.is_visible,
             late_early_attendance_updated_at = ${IST_NOW}
         FROM (
             SELECT m.late_early_attendance_record_id AS record_id, r.ar_id,
                    CASE WHEN r.ar_id IS NOT NULL
                         THEN CAST(:takenId AS INTEGER)
                         ELSE CAST(:pendingId AS INTEGER)
                    END AS status_id,
                    NOT (
                        COALESCE(r.ar_status = 'APPROVED', FALSE)
                        OR COALESCE(
                            d.expected_hours > INTERVAL '0'
                            AND d.total_hours >= d.expected_hours, FALSE)
                    ) AS is_visible
             FROM public.late_early_attendance m
             LEFT JOIN LATERAL (
                 SELECT da.total_hours, da.expected_hours
                 FROM public.daily_attendance da
                 WHERE da.emp_id = m.late_early_attendance_emp_id
                   AND da.attendance_date = m.late_early_attendance_attendance_date
                   AND da.is_current = TRUE
                 LIMIT 1
             ) d ON TRUE
             LEFT JOIN LATERAL (
                 SELECT ar.ar_id, ar.ar_status
                 FROM public.attendance_regularization ar
                 WHERE ar.ar_pr_id = m.late_early_attendance_pr_id
                   AND ar.ar_attendance_date = m.late_early_attendance_attendance_date
                   AND ar.ar_status IN ('PENDING_MANAGER', 'PENDING_HR', 'APPROVED')
                 ORDER BY (ar.ar_status = 'APPROVED') DESC, ar.ar_id DESC
                 LIMIT 1
             ) r ON TRUE
         ) x
         WHERE le.late_early_attendance_record_id = x.record_id
           AND (le.late_early_attendance_leave_request_id IS NOT NULL
             OR le.late_early_attendance_regularization_id IS DISTINCT FROM x.ar_id
             OR le.late_early_attendance_action_status IS DISTINCT FROM x.status_id
             OR le.late_early_attendance_is_visible IS DISTINCT FROM x.is_visible)
         RETURNING le.late_early_attendance_record_id`,
        {
            replacements: { pendingId: ids.pending_id, takenId: ids.taken_id },
            type: QueryTypes.SELECT,
            transaction
        }
    );
    return rows.length;
}

async function refreshLateEarlyRecords() {
    try {
        await linkLateEarlyRecords();
    } catch (error) {
        console.error('[LATE EARLY REFRESH ERROR]', error);
    }
}

/** No arguments -> yesterday only. Today is never included. */
/** No arguments -> yesterday only. Today is never included. */
async function syncLateEarlyAttendance({ fromDate = null, toDate = null } = {}) {
    return sequelize.transaction(async (transaction) => {
        const ids = await getActionStatusIds(transaction);

        const replacements = { fromDate, toDate, pendingId: ids.pending_id };
        const range = (column) => `
            ${column} >= COALESCE(CAST(:fromDate AS DATE), ${YESTERDAY})
            AND ${column} <= LEAST(COALESCE(CAST(:toDate AS DATE), ${YESTERDAY}), ${YESTERDAY})`;
        const options = { replacements, type: QueryTypes.SELECT, transaction };

        // 1. Insert / refresh late or early days with shift details
        const saved = await sequelize.query(
            `INSERT INTO public.late_early_attendance AS le (
                late_early_attendance_pr_id, late_early_attendance_emp_id,
                late_early_attendance_attendance_date, late_early_attendance_daily_attendance_id,
                late_early_attendance_punch_in, late_early_attendance_punch_out,
                late_early_attendance_late_minutes, late_early_attendance_early_minutes,
                late_early_attendance_is_late_come, late_early_attendance_is_early_go,
                late_early_attendance_action_status, late_early_attendance_is_active,
                late_early_attendance_created_at, late_early_attendance_updated_at,
                late_early_attendance_shift_id, late_early_attendance_shift_code,
                late_early_attendance_shift_name, late_early_attendance_shift_start,
                late_early_attendance_shift_end, late_early_attendance_day_status_id
             )
             SELECT DISTINCT ON (da.emp_id, da.attendance_date)
                o.pr_id, da.emp_id, da.attendance_date, da.${DAILY_PK},
                da.punch_in, da.punch_out,
                CASE WHEN da.is_late_arrived THEN COALESCE(da.late_arrival, 0) ELSE 0 END,
                CASE WHEN da.is_early_gone THEN COALESCE(da.early_go, 0) ELSE 0 END,
                COALESCE(da.is_late_arrived, FALSE), COALESCE(da.is_early_gone, FALSE),
                CAST(:pendingId AS INTEGER), TRUE, ${IST_NOW}, ${IST_NOW},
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
               AND (da.is_late_arrived = TRUE OR da.is_early_gone = TRUE)
               AND ${range('da.attendance_date')}
             ORDER BY da.emp_id, da.attendance_date, o.or_is_active DESC NULLS LAST
             ON CONFLICT (late_early_attendance_emp_id, late_early_attendance_attendance_date)
             DO UPDATE SET
                late_early_attendance_pr_id = EXCLUDED.late_early_attendance_pr_id,
                late_early_attendance_daily_attendance_id = EXCLUDED.late_early_attendance_daily_attendance_id,
                late_early_attendance_punch_in = EXCLUDED.late_early_attendance_punch_in,
                late_early_attendance_punch_out = EXCLUDED.late_early_attendance_punch_out,
                late_early_attendance_late_minutes = EXCLUDED.late_early_attendance_late_minutes,
                late_early_attendance_early_minutes = EXCLUDED.late_early_attendance_early_minutes,
                late_early_attendance_is_late_come = EXCLUDED.late_early_attendance_is_late_come,
                late_early_attendance_is_early_go = EXCLUDED.late_early_attendance_is_early_go,
                late_early_attendance_shift_id = EXCLUDED.late_early_attendance_shift_id,
                late_early_attendance_shift_code = EXCLUDED.late_early_attendance_shift_code,
                late_early_attendance_shift_name = EXCLUDED.late_early_attendance_shift_name,
                late_early_attendance_shift_start = EXCLUDED.late_early_attendance_shift_start,
                late_early_attendance_shift_end = EXCLUDED.late_early_attendance_shift_end,
                late_early_attendance_day_status_id = EXCLUDED.late_early_attendance_day_status_id,
                late_early_attendance_is_active = TRUE,
                late_early_attendance_updated_at = ${IST_NOW}
             RETURNING late_early_attendance_record_id`,
            options
        );

        // 2. Link regularization and set Pending / Taken
        const linked = await linkLateEarlyRecords(transaction);

        // 3. Deactivate days no longer late/early that have no regularization
        const deactivated = await sequelize.query(
            `UPDATE public.late_early_attendance le
             SET late_early_attendance_is_active = FALSE,
                 late_early_attendance_updated_at = ${IST_NOW}
             FROM public.daily_attendance da
             WHERE da.emp_id = le.late_early_attendance_emp_id
               AND da.attendance_date = le.late_early_attendance_attendance_date
               AND da.is_current = TRUE
               AND COALESCE(da.is_late_arrived, FALSE) = FALSE
               AND COALESCE(da.is_early_gone, FALSE) = FALSE
               AND le.late_early_attendance_is_active = TRUE
               AND le.late_early_attendance_regularization_id IS NULL
               AND ${range('le.late_early_attendance_attendance_date')}
             RETURNING le.late_early_attendance_record_id`,
            options
        );

        return { saved: saved.length, linked, deactivated: deactivated.length };
    });
}

const backfillLateEarlyAttendance = () =>
    syncLateEarlyAttendance({ fromDate: BACKFILL_START_DATE });

// Daily cron: last 2 months (up to yesterday)
function syncRecentLateEarlyAttendance() {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    ist.setUTCMonth(ist.getUTCMonth() - RECENT_MONTHS);
    return syncLateEarlyAttendance({ fromDate: ist.toISOString().slice(0, 10) });
}

/* Moves the current chain to history. Called before a restart. */
async function archiveChain(client, requestId) {
  await client.query(
    `INSERT INTO public.leave_request_steps_history
     SELECT s.*, CURRENT_TIMESTAMP
     FROM public.leave_request_steps s
     WHERE s.lrs_leave_request_id = $1`,
    [requestId]
  );
  await client.query(
    `DELETE FROM public.leave_request_steps
     WHERE lrs_leave_request_id = $1`,
    [requestId]
  );
}

module.exports = {
    linkLateEarlyRecords,
    syncLateEarlyAttendance,
    syncRecentLateEarlyAttendance,
    backfillLateEarlyAttendance,
    refreshLateEarlyRecords,
    archiveChain
};