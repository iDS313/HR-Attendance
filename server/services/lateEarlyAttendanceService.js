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
            MAX(action_status_record_id) FILTER (WHERE LOWER(TRIM(action_status_name)) = 'pending') AS pending_id,
            MAX(action_status_record_id) FILTER (WHERE LOWER(TRIM(action_status_name)) = 'taken') AS taken_id
         FROM public.action_status`,
        { type: QueryTypes.SELECT, transaction }
    );
    if (!ids?.pending_id || !ids?.taken_id) {
        throw new Error("'Pending' / 'Taken' not found in action_status");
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
         SET late_early_attendance_leave_request_id = x.leave_id,
             late_early_attendance_regularization_id = x.ar_id,
             late_early_attendance_action_status = x.status_id,
             late_early_attendance_updated_at = ${IST_NOW}
         FROM (
             SELECT m.late_early_attendance_record_id AS record_id, l.leave_id, r.ar_id,
                    CASE WHEN l.leave_id IS NOT NULL OR r.ar_id IS NOT NULL
                         THEN CAST(:takenId AS INTEGER)
                         ELSE CAST(:pendingId AS INTEGER)
                    END AS status_id
             FROM public.late_early_attendance m
             LEFT JOIN LATERAL (
                 SELECT lr.lr_leave_request_id AS leave_id
                 FROM public.leave_requests lr
                 JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
                 WHERE lr.lr_pr_id = m.late_early_attendance_pr_id
                   AND m.late_early_attendance_attendance_date
                       BETWEEN lr.lr_from_date::DATE AND lr.lr_to_date::DATE
                   AND LOWER(ls.ls_leave_status_name) IN ('pending', 'approved')
                 ORDER BY (LOWER(ls.ls_leave_status_name) = 'approved') DESC,
                          lr.lr_leave_request_id DESC
                 LIMIT 1
             ) l ON TRUE
             LEFT JOIN LATERAL (
                 SELECT ar.ar_id
                 FROM public.attendance_regularization ar
                 WHERE ar.ar_pr_id = m.late_early_attendance_pr_id
                   AND ar.ar_attendance_date = m.late_early_attendance_attendance_date
                   AND ar.ar_status IN ('PENDING_MANAGER', 'PENDING_HR', 'APPROVED')
                 ORDER BY ar.ar_id DESC
                 LIMIT 1
             ) r ON TRUE
         ) x
         WHERE le.late_early_attendance_record_id = x.record_id
           AND (le.late_early_attendance_leave_request_id IS DISTINCT FROM x.leave_id
             OR le.late_early_attendance_regularization_id IS DISTINCT FROM x.ar_id
             OR le.late_early_attendance_action_status IS DISTINCT FROM x.status_id)
         RETURNING le.late_early_attendance_record_id`,
        {
            replacements: { pendingId: ids.pending_id, takenId: ids.taken_id },
            type: QueryTypes.SELECT,
            transaction
        }
    );
    return rows.length;
}

/** No arguments -> yesterday only. Today is never included. */
async function syncLateEarlyAttendance({ fromDate = null, toDate = null } = {}) {
    return sequelize.transaction(async (transaction) => {
        const ids = await getActionStatusIds(transaction);

        const replacements = { fromDate, toDate, pendingId: ids.pending_id };
        const range = (column) => `
            ${column} >= COALESCE(CAST(:fromDate AS DATE), ${YESTERDAY})
            AND ${column} <= LEAST(COALESCE(CAST(:toDate AS DATE), ${YESTERDAY}), ${YESTERDAY})`;
        const options = { replacements, type: QueryTypes.SELECT, transaction };

        // 1. Insert / refresh late or early days
        const saved = await sequelize.query(
            `INSERT INTO public.late_early_attendance AS le (
                late_early_attendance_pr_id, late_early_attendance_emp_id,
                late_early_attendance_attendance_date, late_early_attendance_daily_attendance_id,
                late_early_attendance_punch_in, late_early_attendance_punch_out,
                late_early_attendance_late_minutes, late_early_attendance_early_minutes,
                late_early_attendance_is_late_come, late_early_attendance_is_early_go,
                late_early_attendance_action_status, late_early_attendance_is_active,
                late_early_attendance_created_at, late_early_attendance_updated_at
             )
             SELECT DISTINCT ON (da.emp_id, da.attendance_date)
                o.pr_id, da.emp_id, da.attendance_date, da.${DAILY_PK},
                da.punch_in, da.punch_out,
                CASE WHEN da.is_late_arrived THEN COALESCE(da.late_arrival, 0) ELSE 0 END,
                CASE WHEN da.is_early_gone THEN COALESCE(da.early_go, 0) ELSE 0 END,
                COALESCE(da.is_late_arrived, FALSE), COALESCE(da.is_early_gone, FALSE),
                CAST(:pendingId AS INTEGER), TRUE, ${IST_NOW}, ${IST_NOW}
             FROM public.daily_attendance da
             LEFT JOIN public.organizations o ON TRIM(o.or_emp_id) = da.emp_id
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
                late_early_attendance_is_active = TRUE,
                late_early_attendance_updated_at = ${IST_NOW}
             WHERE le.late_early_attendance_is_active = FALSE
                OR le.late_early_attendance_daily_attendance_id IS DISTINCT FROM EXCLUDED.late_early_attendance_daily_attendance_id
                OR le.late_early_attendance_punch_in IS DISTINCT FROM EXCLUDED.late_early_attendance_punch_in
                OR le.late_early_attendance_punch_out IS DISTINCT FROM EXCLUDED.late_early_attendance_punch_out
                OR le.late_early_attendance_late_minutes IS DISTINCT FROM EXCLUDED.late_early_attendance_late_minutes
                OR le.late_early_attendance_early_minutes IS DISTINCT FROM EXCLUDED.late_early_attendance_early_minutes
                OR le.late_early_attendance_is_late_come IS DISTINCT FROM EXCLUDED.late_early_attendance_is_late_come
                OR le.late_early_attendance_is_early_go IS DISTINCT FROM EXCLUDED.late_early_attendance_is_early_go
             RETURNING late_early_attendance_record_id`,
            options
        );

        // 2. Attach leave / regularization ids and set Pending / Taken
        const linked = await linkLateEarlyRecords(transaction);

        // 3. Deactivate days no longer late/early that have no request or action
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
               AND le.late_early_attendance_leave_request_id IS NULL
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

module.exports = {
    linkLateEarlyRecords,
    syncLateEarlyAttendance,
    syncRecentLateEarlyAttendance,
    backfillLateEarlyAttendance
};