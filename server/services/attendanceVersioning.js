/**
 * services/attendanceVersioning.js
 *
 * Versioned attendance rows (daily_attendance / weekly_attendance /
 * monthly_attendance).
 *
 * Each table keeps one row per VERSION of a day. Exactly one row per
 * (emp_id, attendance_date) has is_current = TRUE (enforced by a partial unique
 * index). The models must have  defaultScope: { where: { is_current: true } }
 * so normal finds only see the current row.
 *
 *   approve  -> supersedeAndInsert()   old row  : is_current = FALSE, superseded_by_regularization_id = ar_id
 *                                      new row  : is_current = TRUE,  is_regularized = TRUE, regularization_id = ar_id
 *   revert   -> revertVersionedRow()   new row  : is_current = FALSE (kept as history)
 *                                      old row  : is_current = TRUE again
 *
 * Both functions must run inside the caller's transaction. The order of the two
 * updates matters: the "current" slot is freed first, then taken.
 */

const { Sequelize } = require("sequelize");

const NOW_IST = Sequelize.literal(
  "CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata'"
);

/**
 * Replace the current row of a day with a new regularized row.
 *
 * @param {Object}  p
 * @param {Model}   p.Model        DailyAttendance | WeeklyAttendance | MonthlyAttendance
 * @param {Model|null} p.current   the current row (loaded with lock), or null if the day has no row yet
 * @param {Object}  p.values       the new row's data (emp_id, attendance_date, punch_in, punch_out,
 *                                 total_hours, expected_hours, late_arrival, is_late_arrived,
 *                                 early_go, is_early_gone, status_id ...). Do not pass id.
 * @param {number}  p.requestId    attendance_regularization.ar_id
 * @param {number}  p.hrPrId       pr_id of the HR user approving
 * @param {Object}  p.transaction  Sequelize transaction
 */
async function supersedeAndInsert({
  Model,
  current,
  values,
  requestId,
  hrPrId,
  transaction,
}) {
  if (!Model || !values || !transaction) {
    throw new Error("supersedeAndInsert: Model, values and transaction are required");
  }

  if (!requestId) {
    throw new Error("supersedeAndInsert: requestId is required");
  }

  if (current) {
    await current.update(
      {
        is_current: false,
        superseded_at: NOW_IST,
        superseded_by_regularization_id: requestId,
      },
      { transaction }
    );
  }

  // never copy the old primary key or old version markers into the new row
  const {
    id,
    is_current,
    superseded_at,
    superseded_by_regularization_id,
    ...rest
  } = values;

  return Model.create(
    {
      ...rest,
      is_current: true,
      superseded_at: null,
      superseded_by_regularization_id: null,
      is_regularized: true,
      regularization_id: requestId,
      regularized_at: NOW_IST,
      regularized_by: hrPrId,
      created_at: NOW_IST,
      updated_at: NOW_IST,
    },
    { transaction }
  );
}

/**
 * Undo supersedeAndInsert for one table: the regularized row becomes history and
 * the original row is current again. If the day had no row before the
 * regularization there is nothing to bring back; the attendance cron recreates
 * the normal row on its next run.
 */
async function revertVersionedRow(
  Model,
  empId,
  attendanceDate,
  requestId,
  transaction
) {
  // the regularized row (default scope = current row only)
  const regularized = await Model.findOne({
    where: {
      emp_id: String(empId),
      attendance_date: attendanceDate,
      regularization_id: requestId,
      is_regularized: true,
    },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  // the original row this request superseded
  const previous = await Model.unscoped().findOne({
    where: {
      emp_id: String(empId),
      attendance_date: attendanceDate,
      superseded_by_regularization_id: requestId,
    },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  // order matters: free the "current" slot first
  if (regularized) {
    await regularized.update(
      { is_current: false, superseded_at: NOW_IST },
      { transaction }
    );
  }

  if (previous) {
    await previous.update(
      {
        is_current: true,
        superseded_at: null,
        superseded_by_regularization_id: null,
      },
      { transaction }
    );
  }

  return { regularized: Boolean(regularized), restored: Boolean(previous) };
}

module.exports = { NOW_IST, supersedeAndInsert, revertVersionedRow };