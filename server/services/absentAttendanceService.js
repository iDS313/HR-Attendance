
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../db/SequelizeDB');
const { refreshHalfDayRecords } = require('./halfDayAttendanceService');

const BACKFILL_START_DATE =
    process.env.ATTENDANCE_BACKFILL_START_DATE || '2026-11-01';

const DAILY_PK = 'id';

const YESTERDAY = `
    ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE - 1)
`;

/**
 * Links leave and regularization requests with absent records.
 *
 * Visibility:
 * Approved leave             -> FALSE
 * Approved regularization    -> FALSE
 * Pending requests           -> TRUE
 * Rejected / no request      -> TRUE
 *
 * Action status:
 * Request exists -> Request Raised
 * No request     -> Pending
 */
async function linkAbsentRecords(
    transaction,
    { fromDate = null, toDate = null } = {}
) {
    const [ids] = await sequelize.query(
        `
        SELECT
            MAX(action_status_record_id)
                FILTER (WHERE LOWER(TRIM(action_status_name)) = 'pending')
                AS pending_id,

            MAX(action_status_record_id)
                FILTER (WHERE LOWER(TRIM(action_status_name)) = 'request raised')
                AS taken_id

        FROM public.action_status
        `,
        { type: QueryTypes.SELECT, transaction }
    );

    if (!ids?.pending_id || !ids?.taken_id) {
        throw new Error(
            "'Pending' / 'Request Raised' not found in action_status"
        );
    }

    const rows = await sequelize.query(
        `
        UPDATE public.absent_attendance aa
        SET
            absent_attendance_leave_request_id = x.leave_id,
            absent_attendance_regularization_id = x.ar_id,
            absent_attendance_action_status = x.status_id,
            absent_attendance_is_visible = x.is_visible,
            absent_attendance_updated_at = CURRENT_TIMESTAMP

        FROM (
            SELECT
                a.absent_attendance_record_id AS record_id,
                l.leave_id,
                l.leave_status,
                r.ar_id,
                r.ar_status,

                CASE
                    WHEN l.leave_id IS NOT NULL
                      OR r.ar_id IS NOT NULL
                    THEN CAST(:takenId AS INTEGER)
                    ELSE CAST(:pendingId AS INTEGER)
                END AS status_id,

                CASE
                    WHEN LOWER(TRIM(COALESCE(l.leave_status, ''))) = 'approved'
                      OR r.ar_status = 'APPROVED'
                    THEN FALSE
                    ELSE TRUE
                END AS is_visible

            FROM public.absent_attendance a

            LEFT JOIN LATERAL (
                SELECT
                    lr.lr_leave_request_id AS leave_id,
                    ls.ls_leave_status_name AS leave_status
                FROM public.leave_requests lr
                JOIN public.leave_status ls
                    ON ls.ls_leave_status_id = lr.lr_status_id
                WHERE lr.lr_pr_id = a.absent_attendance_pr_id
                  AND a.absent_attendance_attendance_date
                      BETWEEN lr.lr_from_date::DATE
                      AND lr.lr_to_date::DATE
                  AND LOWER(TRIM(ls.ls_leave_status_name))
                      IN ('pending', 'approved')
                ORDER BY
                    (LOWER(TRIM(ls.ls_leave_status_name)) = 'approved') DESC,
                    lr.lr_leave_request_id DESC
                LIMIT 1
            ) l ON TRUE

            LEFT JOIN LATERAL (
                SELECT
                    ar.ar_id,
                    ar.ar_status
                FROM public.attendance_regularization ar
                WHERE ar.ar_pr_id = a.absent_attendance_pr_id
                  AND ar.ar_attendance_date =
                      a.absent_attendance_attendance_date
                  AND ar.ar_status IN (
                      'PENDING_MANAGER',
                      'PENDING_HR',
                      'APPROVED'
                  )
                ORDER BY
                    (ar.ar_status = 'APPROVED') DESC,
                    ar.ar_id DESC
                LIMIT 1
            ) r ON TRUE

            WHERE a.absent_attendance_is_active = TRUE
              AND a.absent_attendance_attendance_date >=
                  COALESCE(CAST(:fromDate AS DATE), ${YESTERDAY})
              AND a.absent_attendance_attendance_date <=
                  LEAST(
                      COALESCE(CAST(:toDate AS DATE), ${YESTERDAY}),
                      ${YESTERDAY}
                  )
        ) x

        WHERE aa.absent_attendance_record_id = x.record_id
          AND (
              aa.absent_attendance_leave_request_id
                  IS DISTINCT FROM x.leave_id
              OR aa.absent_attendance_regularization_id
                  IS DISTINCT FROM x.ar_id
              OR aa.absent_attendance_action_status
                  IS DISTINCT FROM x.status_id
              OR aa.absent_attendance_is_visible
                  IS DISTINCT FROM x.is_visible
          )

        RETURNING aa.absent_attendance_record_id
        `,
        {
            replacements: {
                pendingId: ids.pending_id,
                takenId: ids.taken_id,
                fromDate,
                toDate
            },
            type: QueryTypes.SELECT,
            transaction
        }
    );

    return rows.length;
}

/**
 * NEW: Hides absent records whose regularization is approved.
 * No date limit, so late approvals are covered.
 */
async function hideApprovedRegularizations(transaction) {
    const rows = await sequelize.query(
        `
        UPDATE public.absent_attendance aa
        SET
            absent_attendance_regularization_id = ar.ar_id,
            absent_attendance_action_status = (
                SELECT MAX(action_status_record_id)
                FROM public.action_status
                WHERE LOWER(TRIM(action_status_name)) = 'request raised'
            ),
            absent_attendance_is_visible = FALSE,
            absent_attendance_updated_at = CURRENT_TIMESTAMP

        FROM public.attendance_regularization ar

        WHERE ar.ar_pr_id = aa.absent_attendance_pr_id
          AND ar.ar_attendance_date::DATE =
              aa.absent_attendance_attendance_date
          AND UPPER(TRIM(ar.ar_status)) = 'APPROVED'
          AND aa.absent_attendance_is_active = TRUE
          AND aa.absent_attendance_is_visible = TRUE

        RETURNING aa.absent_attendance_record_id
        `,
        { type: QueryTypes.SELECT, transaction }
    );

    return rows.length;
}

/**
 * Synchronizes absent attendance.
 *
 * No arguments -> yesterday only.
 * Today is never included.
 */
async function syncAbsentAttendance({
    fromDate = null,
    toDate = null
} = {}) {
    return sequelize.transaction(async (transaction) => {
        // 1. Get Absent attendance status
        const [status] = await sequelize.query(
            `
            SELECT MAX(id) AS id
            FROM public.attendence_status
            WHERE is_active = TRUE
              AND LOWER(TRIM(status_name)) = 'absent'
            `,
            { type: QueryTypes.SELECT, transaction }
        );

        if (!status?.id) {
            throw new Error(
                "'Absent' status not found in attendence_status"
            );
        }

        const replacements = { fromDate, toDate, absentId: status.id };

        const range = (column) => `
            ${column} >= COALESCE(CAST(:fromDate AS DATE), ${YESTERDAY})
            AND ${column} <= LEAST(
                COALESCE(CAST(:toDate AS DATE), ${YESTERDAY}),
                ${YESTERDAY}
            )
        `;

        const options = {
            replacements,
            type: QueryTypes.SELECT,
            transaction
        };

        // 2. Insert new absent records.
        // Reactivate if employee becomes absent again.
        const saved = await sequelize.query(
            `
            INSERT INTO public.absent_attendance AS aa (
                absent_attendance_pr_id,
                absent_attendance_emp_id,
                absent_attendance_attendance_date,
                absent_attendance_daily_attendance_id,
                absent_attendance_expected_hours,
                absent_attendance_is_active,
                absent_attendance_is_visible,
                absent_attendance_created_at,
                absent_attendance_updated_at
            )
            SELECT DISTINCT ON (da.emp_id, da.attendance_date)
                o.pr_id,
                da.emp_id,
                da.attendance_date,
                da.${DAILY_PK},
                da.expected_hours,
                TRUE,
                TRUE,
                CURRENT_TIMESTAMP,
                CURRENT_TIMESTAMP
            FROM public.daily_attendance da
            LEFT JOIN public.organizations o
                ON TRIM(o.or_emp_id) = da.emp_id
            WHERE da.is_current = TRUE
              AND da.status_id = :absentId
              AND ${range('da.attendance_date')}
            ORDER BY
                da.emp_id,
                da.attendance_date,
                o.or_is_active DESC NULLS LAST

            ON CONFLICT (
                absent_attendance_emp_id,
                absent_attendance_attendance_date
            )
            DO UPDATE SET
                absent_attendance_pr_id = EXCLUDED.absent_attendance_pr_id,
                absent_attendance_daily_attendance_id =
                    EXCLUDED.absent_attendance_daily_attendance_id,
                absent_attendance_expected_hours =
                    EXCLUDED.absent_attendance_expected_hours,
                absent_attendance_is_active = TRUE,
                absent_attendance_is_visible = TRUE,
                absent_attendance_updated_at = CURRENT_TIMESTAMP
            WHERE aa.absent_attendance_is_active = FALSE

            RETURNING absent_attendance_record_id
            `,
            options
        );

        // 3. Link leave / regularization requests.
        const linked = await linkAbsentRecords(
            transaction,
            { fromDate, toDate }
        );

        // 4. Deactivate records that are no longer Absent.
        const deactivated = await sequelize.query(
            `
            UPDATE public.absent_attendance aa
            SET
                absent_attendance_is_active = FALSE,
                absent_attendance_is_visible = FALSE,
                absent_attendance_updated_at = CURRENT_TIMESTAMP
            FROM public.daily_attendance da
            WHERE da.emp_id = aa.absent_attendance_emp_id
              AND da.attendance_date = aa.absent_attendance_attendance_date
              AND da.is_current = TRUE
              AND da.status_id IS DISTINCT FROM :absentId
              AND aa.absent_attendance_is_active = TRUE
              AND ${range('aa.absent_attendance_attendance_date')}
            RETURNING aa.absent_attendance_record_id
            `,
            options
        );

        // 5. NEW: Hide approved regularizations (any date)
        const hidden = await hideApprovedRegularizations(transaction);

        return {
            saved: saved.length,
            linked,
            deactivated: deactivated.length,
            hidden
        };
    });
}

/**
 * Backfill attendance from configured start date.
 */
const backfillAbsentAttendance = () =>
    syncAbsentAttendance({ fromDate: BACKFILL_START_DATE });

/**
 * Daily cron: synchronize last 3 days.
 */
function syncRecentAbsentAttendance() {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);

    ist.setUTCDate(ist.getUTCDate() - 3);

    return syncAbsentAttendance({
        fromDate: ist.toISOString().slice(0, 10)
    });
}

async function refreshAbsentRecords() {
     await refreshHalfDayRecords();
    try {
        await linkAbsentRecords(undefined, { fromDate: BACKFILL_START_DATE });
    } catch (error) {
        console.error('[ABSENT REFRESH ERROR]', error);
    }
}

module.exports = {
    linkAbsentRecords,
    refreshAbsentRecords,
    syncAbsentAttendance,
    syncRecentAbsentAttendance,
    backfillAbsentAttendance
};