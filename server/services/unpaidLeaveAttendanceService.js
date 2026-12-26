
const { sequelize } = require("../db/SequelizeDB");

const IST_NOW = `NOW() AT TIME ZONE 'Asia/Kolkata'`;

const linkUnpaidLeaveRecords = async () => {
    const transaction = await sequelize.transaction();

    try {
        // =====================================================
        // 1. INSERT / UPDATE UNPAID LEAVE RECORDS
        //    Only last 3 months of approved unpaid leaves
        // =====================================================

        await sequelize.query(
            `
            WITH date_limits AS
            (
                SELECT
                    (
                        (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
                        - INTERVAL '3 months'
                    )::DATE AS cutoff_date,

                    (
                        CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata'
                    )::DATE AS today_date
            ),

            unpaid_leave_dates AS
            (
                SELECT
                    lr.lr_leave_request_id,
                    lr.lr_pr_id,
                    TRIM(o.or_emp_id) AS emp_id,
                    d.attendance_date::DATE AS attendance_date,
                    lr.lr_leave_type_id,

                    COALESCE(
                        lr.lr_is_half_day,
                        FALSE
                    ) AS is_half_day,

                    CASE
                        WHEN lr.lr_is_half_day = TRUE THEN 0.5
                        ELSE 1.0
                    END AS leave_days,

                    lr.lr_half_day,

                    da.id AS daily_attendance_id,

                    da.expected_hours::TEXT AS expected_hours

                FROM public.leave_requests lr

                INNER JOIN public.leave_types lt
                    ON lt.lt_leave_type_id = lr.lr_leave_type_id
                   AND lt.lt_is_paid = FALSE

                INNER JOIN public.organizations o
                    ON o.pr_id = lr.lr_pr_id
                   AND COALESCE(o.or_is_active, TRUE) = TRUE

                CROSS JOIN date_limits dl

                CROSS JOIN LATERAL
                (
                    SELECT generate_series(
                        GREATEST(
                            lr.lr_from_date,
                            dl.cutoff_date
                        )::TIMESTAMP,

                        LEAST(
                            lr.lr_to_date,
                            dl.today_date
                        )::TIMESTAMP,

                        INTERVAL '1 day'
                    )::DATE AS attendance_date
                ) d

                LEFT JOIN public.daily_attendance da
                    ON TRIM(da.emp_id) = TRIM(o.or_emp_id)
                   AND da.attendance_date = d.attendance_date
                   AND da.is_current = TRUE

                WHERE lr.lr_status_id = 2

                  AND lr.lr_from_date <= lr.lr_to_date

                  AND lr.lr_to_date >= dl.cutoff_date

                  AND lr.lr_from_date <= dl.today_date

                  AND o.or_emp_id IS NOT NULL

                  AND TRIM(o.or_emp_id) <> ''
            )

            INSERT INTO public.unpaid_leave_attendance
            (
                unpaid_leave_attendance_pr_id,
                unpaid_leave_attendance_emp_id,
                unpaid_leave_attendance_date,
                unpaid_leave_attendance_daily_attendance_id,
                unpaid_leave_attendance_leave_request_id,
                unpaid_leave_attendance_leave_type_id,
                unpaid_leave_attendance_expected_hours,
                unpaid_leave_attendance_days,
                unpaid_leave_attendance_is_half_day,
                unpaid_leave_attendance_half_day,
                unpaid_leave_attendance_is_active,
                unpaid_leave_attendance_created_at,
                unpaid_leave_attendance_updated_at
            )

            SELECT
                lr_pr_id,
                emp_id,
                attendance_date,
                daily_attendance_id,
                lr_leave_request_id,
                lr_leave_type_id,
                expected_hours,
                leave_days,
                is_half_day,
                lr_half_day,
                TRUE,
                ${IST_NOW},
                ${IST_NOW}

            FROM unpaid_leave_dates

            ON CONFLICT
            (
                unpaid_leave_attendance_leave_request_id,
                unpaid_leave_attendance_date
            )

            DO UPDATE SET

                unpaid_leave_attendance_pr_id =
                    EXCLUDED.unpaid_leave_attendance_pr_id,

                unpaid_leave_attendance_emp_id =
                    EXCLUDED.unpaid_leave_attendance_emp_id,

                unpaid_leave_attendance_daily_attendance_id =
                    EXCLUDED.unpaid_leave_attendance_daily_attendance_id,

                unpaid_leave_attendance_leave_type_id =
                    EXCLUDED.unpaid_leave_attendance_leave_type_id,

                unpaid_leave_attendance_expected_hours =
                    EXCLUDED.unpaid_leave_attendance_expected_hours,

                unpaid_leave_attendance_days =
                    EXCLUDED.unpaid_leave_attendance_days,

                unpaid_leave_attendance_is_half_day =
                    EXCLUDED.unpaid_leave_attendance_is_half_day,

                unpaid_leave_attendance_half_day =
                    EXCLUDED.unpaid_leave_attendance_half_day,

                unpaid_leave_attendance_is_active = TRUE,

                unpaid_leave_attendance_updated_at = ${IST_NOW}
            `,
            { transaction }
        );

        // =====================================================
        // 2. DEACTIVATE RECORDS OLDER THAN LAST 3 MONTHS
        // =====================================================

        await sequelize.query(
            `
            UPDATE public.unpaid_leave_attendance

            SET
                unpaid_leave_attendance_is_active = FALSE,
                unpaid_leave_attendance_updated_at = ${IST_NOW}

            WHERE unpaid_leave_attendance_is_active = TRUE

              AND unpaid_leave_attendance_date <
              (
                  (
                      CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata'
                  )::DATE - INTERVAL '3 months'
              )::DATE
            `,
            { transaction }
        );

        // =====================================================
        // 3. DEACTIVATE RECORDS WITHOUT APPROVED UNPAID LEAVE
        // =====================================================

        await sequelize.query(
            `
            UPDATE public.unpaid_leave_attendance ua

            SET
                unpaid_leave_attendance_is_active = FALSE,
                unpaid_leave_attendance_updated_at = ${IST_NOW}

            WHERE ua.unpaid_leave_attendance_is_active = TRUE

              AND NOT EXISTS
              (
                  SELECT 1

                  FROM public.leave_requests lr

                  INNER JOIN public.leave_types lt
                      ON lt.lt_leave_type_id = lr.lr_leave_type_id
                     AND lt.lt_is_paid = FALSE

                  WHERE lr.lr_leave_request_id =
                        ua.unpaid_leave_attendance_leave_request_id

                    AND lr.lr_status_id = 2

                    AND ua.unpaid_leave_attendance_date
                        BETWEEN lr.lr_from_date AND lr.lr_to_date
              )
            `,
            { transaction }
        );

        // =====================================================
        // 4. REFRESH DAILY ATTENDANCE ID AND EXPECTED HOURS
        // =====================================================

        await sequelize.query(
            `
            UPDATE public.unpaid_leave_attendance ua

            SET
                unpaid_leave_attendance_daily_attendance_id = da.id,

                unpaid_leave_attendance_expected_hours =
                    da.expected_hours::TEXT,

                unpaid_leave_attendance_updated_at = ${IST_NOW}

            FROM public.daily_attendance da

            WHERE TRIM(da.emp_id) =
                  TRIM(ua.unpaid_leave_attendance_emp_id)

              AND da.attendance_date =
                  ua.unpaid_leave_attendance_date

              AND da.is_current = TRUE

              AND ua.unpaid_leave_attendance_is_active = TRUE

              AND
              (
                  ua.unpaid_leave_attendance_daily_attendance_id
                      IS DISTINCT FROM da.id

                  OR

                  ua.unpaid_leave_attendance_expected_hours
                      IS DISTINCT FROM da.expected_hours::TEXT
              )
            `,
            { transaction }
        );

        // =====================================================
        // 5. COMMIT TRANSACTION
        // =====================================================

        await transaction.commit();

        return {
            success: true,
            message: "Unpaid leave attendance records refreshed successfully for the last 3 months"
        };

    } catch (error) {

        await transaction.rollback();

        console.error(
            "linkUnpaidLeaveRecords failed:",
            error
        );

        throw error;
    }
};

module.exports = {
    linkUnpaidLeaveRecords
};
