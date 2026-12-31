
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../db/SequelizeDB');

const BACKFILL_START_DATE =
    process.env.ATTENDANCE_BACKFILL_START_DATE || '2025-07-01';

const DAILY_PK = 'id';
const RECENT_MONTHS = 2;

const IST_NOW = `(NOW() AT TIME ZONE 'Asia/Kolkata')`;

const YESTERDAY =
    `((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE - 1)`;

// Single Punch condition
const isSinglePunch = (a) => `(
    ${a}.punch_in IS NOT NULL
    AND ${a}.punch_out IS NULL
    AND (
        ${a}.status_id IS NULL
        OR ${a}.status_id IN (
            SELECT s.id
            FROM public.attendence_status s
            WHERE REPLACE(
                REPLACE(LOWER(TRIM(s.status_name)), ' ', ''),
                '-',
                ''
            ) IN ('singlepunch', 'missingpunch')
        )
    )
)`;

// Get action status IDs
async function getActionStatusIds(transaction) {
    const [ids] = await sequelize.query(
        `
        SELECT
            MAX(action_status_record_id)
                FILTER (
                    WHERE LOWER(TRIM(action_status_name)) = 'pending'
                ) AS pending_id,

            MAX(action_status_record_id)
                FILTER (
                    WHERE LOWER(TRIM(action_status_name)) = 'request raised'
                ) AS taken_id

        FROM public.action_status
        `,
        {
            type: QueryTypes.SELECT,
            transaction
        }
    );

    if (!ids?.pending_id || !ids?.taken_id) {
        throw new Error(
            "'Pending' / 'Request Raised' not found in action_status"
        );
    }

    return ids;
}

// Link regularization records and update visibility
async function linkMissingPunchRecords(transaction) {
    const ids = await getActionStatusIds(transaction);

    const rows = await sequelize.query(
        `
        UPDATE public.missing_punch_attendance mp

        SET
            missing_punch_attendance_leave_request_id = NULL,

            missing_punch_attendance_regularization_id = x.ar_id,

            missing_punch_attendance_action_status = x.status_id,

            missing_punch_attendance_is_visible =
                CASE
                    WHEN x.ar_status = 'APPROVED' THEN FALSE
                    ELSE TRUE
                END,

            missing_punch_attendance_updated_at = ${IST_NOW}

        FROM (
            SELECT
                m.missing_punch_attendance_record_id AS record_id,
                r.ar_id,
                r.ar_status,

                CASE
                    WHEN r.ar_id IS NOT NULL
                    THEN CAST(:takenId AS BIGINT)
                    ELSE CAST(:pendingId AS BIGINT)
                END AS status_id

            FROM public.missing_punch_attendance m

            LEFT JOIN LATERAL (
                SELECT
                    ar.ar_id,
                    ar.ar_status

                FROM public.attendance_regularization ar

                WHERE ar.ar_pr_id =
                    m.missing_punch_attendance_pr_id

                AND ar.ar_attendance_date =
                    m.missing_punch_attendance_attendance_date

                AND ar.ar_status IN (
                    'PENDING_MANAGER',
                    'PENDING_HR',
                    'APPROVED'
                )

                ORDER BY ar.ar_id DESC
                LIMIT 1

            ) r ON TRUE

        ) x

        WHERE mp.missing_punch_attendance_record_id = x.record_id

        AND (
            mp.missing_punch_attendance_leave_request_id IS NOT NULL

            OR mp.missing_punch_attendance_regularization_id
                IS DISTINCT FROM x.ar_id

            OR mp.missing_punch_attendance_action_status
                IS DISTINCT FROM x.status_id

            OR mp.missing_punch_attendance_is_visible
                IS DISTINCT FROM
                CASE
                    WHEN x.ar_status = 'APPROVED' THEN FALSE
                    ELSE TRUE
                END
        )

        RETURNING mp.missing_punch_attendance_record_id
        `,
        {
            replacements: {
                pendingId: ids.pending_id,
                takenId: ids.taken_id
            },
            type: QueryTypes.SELECT,
            transaction
        }
    );

    return rows.length;
}

// Refresh visibility immediately after approval
async function refreshMissingPunchVisibility() {
    const rows = await sequelize.query(
        `
        UPDATE public.missing_punch_attendance mp
        SET
            missing_punch_attendance_is_visible = FALSE,
            missing_punch_attendance_updated_at =
                NOW() AT TIME ZONE 'Asia/Kolkata'
        FROM public.attendance_regularization ar
        INNER JOIN public.daily_attendance da
            ON da.emp_id = (
                SELECT TRIM(o.or_emp_id)
                FROM public.organizations o
                WHERE o.pr_id = ar.ar_pr_id
                LIMIT 1
            )
            AND da.attendance_date = ar.ar_attendance_date
            AND da.is_current = TRUE
        INNER JOIN public.attendence_status ats
            ON ats.id = da.status_id
        WHERE ar.ar_id =
            mp.missing_punch_attendance_regularization_id
        AND ar.ar_status = 'APPROVED'
        AND ats.status_name NOT IN (
            'Single Punch',
            'Missing Punch'
        )
        AND mp.missing_punch_attendance_is_visible = TRUE
        RETURNING mp.missing_punch_attendance_record_id
        `,
        {
            type: QueryTypes.SELECT
        }
    );

    return rows.length;
}

// Synchronize missing punch attendance
async function syncMissingPunchAttendance({
    fromDate = null,
    toDate = null
} = {}) {
    return sequelize.transaction(async (transaction) => {

        const ids = await getActionStatusIds(transaction);

        const replacements = {
            fromDate,
            toDate,
            pendingId: ids.pending_id
        };

        const range = (column) => `
            ${column} >= COALESCE(
                CAST(:fromDate AS DATE),
                ${YESTERDAY}
            )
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

        // 1. Insert / refresh Single Punch records
        const saved = await sequelize.query(
            `
            INSERT INTO public.missing_punch_attendance AS mp (

                missing_punch_attendance_pr_id,
                missing_punch_attendance_emp_id,
                missing_punch_attendance_attendance_date,
                missing_punch_attendance_daily_attendance_id,
                missing_punch_attendance_available_punch,
                missing_punch_attendance_action_status,
                missing_punch_attendance_is_active,
                missing_punch_attendance_is_visible,
                missing_punch_attendance_created_at,
                missing_punch_attendance_updated_at,
                missing_punch_attendance_shift_id,
                missing_punch_attendance_shift_code,
                missing_punch_attendance_shift_name,
                missing_punch_attendance_shift_start,
                missing_punch_attendance_shift_end,
                missing_punch_attendance_day_status_id

            )

            SELECT DISTINCT ON (da.emp_id, da.attendance_date)

                o.pr_id,
                da.emp_id,
                da.attendance_date,
                da.${DAILY_PK},
                COALESCE(da.punch_in, da.punch_out),
                CAST(:pendingId AS BIGINT),
                TRUE,
                TRUE,
                ${IST_NOW},
                ${IST_NOW},
                sm.sm_shift_id,
                sm.sm_shift_code,
                sm.sm_shift_name,
                sm.sm_start_time,
                sm.sm_end_time,
                smd.smd_attendance_status_id

            FROM public.daily_attendance da

            LEFT JOIN public.organizations o
                ON TRIM(o.or_emp_id) = da.emp_id

            LEFT JOIN LATERAL (
                SELECT esr.esr_shift_id

                FROM public.employee_shift_roster esr

                WHERE esr.esr_pr_id = o.pr_id

                AND esr.esr_isactive = TRUE

                AND da.attendance_date >= esr.esr_effective_from

                AND (
                    esr.esr_effective_to IS NULL
                    OR da.attendance_date <= esr.esr_effective_to
                )

                ORDER BY
                    (esr.esr_assignment_type = 'MANUAL') DESC,
                    esr.esr_effective_from DESC,
                    esr.esr_roster_id DESC

                LIMIT 1

            ) ros ON TRUE

            LEFT JOIN public.shift_master sm
                ON sm.sm_shift_id = ros.esr_shift_id

            LEFT JOIN public.shift_master_days smd
                ON smd.smd_shift_id = sm.sm_shift_id

                AND smd.smd_day_of_week =
                    EXTRACT(DOW FROM da.attendance_date)

                AND smd.smd_isactive = TRUE

            WHERE da.is_current = TRUE

            AND ${isSinglePunch('da')}

            AND ${range('da.attendance_date')}

            ORDER BY
                da.emp_id,
                da.attendance_date,
                o.or_is_active DESC NULLS LAST

            ON CONFLICT (
                missing_punch_attendance_emp_id,
                missing_punch_attendance_attendance_date
            )

            DO UPDATE SET

                missing_punch_attendance_pr_id =
                    EXCLUDED.missing_punch_attendance_pr_id,

                missing_punch_attendance_daily_attendance_id =
                    EXCLUDED.missing_punch_attendance_daily_attendance_id,

                missing_punch_attendance_available_punch =
                    EXCLUDED.missing_punch_attendance_available_punch,

                missing_punch_attendance_shift_id =
                    EXCLUDED.missing_punch_attendance_shift_id,

                missing_punch_attendance_shift_code =
                    EXCLUDED.missing_punch_attendance_shift_code,

                missing_punch_attendance_shift_name =
                    EXCLUDED.missing_punch_attendance_shift_name,

                missing_punch_attendance_shift_start =
                    EXCLUDED.missing_punch_attendance_shift_start,

                missing_punch_attendance_shift_end =
                    EXCLUDED.missing_punch_attendance_shift_end,

                missing_punch_attendance_day_status_id =
                    EXCLUDED.missing_punch_attendance_day_status_id,

                missing_punch_attendance_is_active = TRUE,

                missing_punch_attendance_updated_at = ${IST_NOW}

            RETURNING missing_punch_attendance_record_id
            `,
            options
        );

        // 2. Link regularization and update visibility
        const linked = await linkMissingPunchRecords(transaction);

        // 3. Deactivate days no longer Single Punch
        const deactivated = await sequelize.query(
            `
            UPDATE public.missing_punch_attendance mp

            SET
                missing_punch_attendance_is_active = FALSE,
                missing_punch_attendance_updated_at = ${IST_NOW}

            FROM public.daily_attendance da

            WHERE da.emp_id =
                mp.missing_punch_attendance_emp_id

            AND da.attendance_date =
                mp.missing_punch_attendance_attendance_date

            AND da.is_current = TRUE

            AND NOT ${isSinglePunch('da')}

            AND mp.missing_punch_attendance_is_active = TRUE

            AND mp.missing_punch_attendance_regularization_id IS NULL

            AND ${range(
                'mp.missing_punch_attendance_attendance_date'
            )}

            RETURNING mp.missing_punch_attendance_record_id
            `,
            options
        );

        return {
            saved: saved.length,
            linked,
            deactivated: deactivated.length
        };
    });
}

// Backfill
const backfillMissingPunchAttendance = () =>
    syncMissingPunchAttendance({
        fromDate: BACKFILL_START_DATE
    });

// Daily cron: last two months
function syncRecentMissingPunchAttendance() {
    const ist = new Date(
        Date.now() + 5.5 * 60 * 60 * 1000
    );

    ist.setUTCMonth(ist.getUTCMonth() - RECENT_MONTHS);

    return syncMissingPunchAttendance({
        fromDate: ist.toISOString().slice(0, 10)
    });
}

module.exports = {
    linkMissingPunchRecords,
    syncMissingPunchAttendance,
    syncRecentMissingPunchAttendance,
    backfillMissingPunchAttendance,
    refreshMissingPunchVisibility
};
