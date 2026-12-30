// Put this next to audit.js
const { DataTypes } = require("sequelize");
const { sequelize } = require("./db/SequelizeDB");

const LeaveLog = sequelize.define("LeaveLog", {
  log_no: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
  log_serial_id: DataTypes.STRING(30), // filled by the database trigger
  leave_request_id: { type: DataTypes.INTEGER, allowNull: false },
  request_id: DataTypes.STRING(50),
  status: { type: DataTypes.STRING(20), allowNull: false },
  change_of_emp: DataTypes.INTEGER,
  change_by_emp: DataTypes.INTEGER,
  created_by: DataTypes.INTEGER,
  created_at: DataTypes.DATE,
  updated_by: DataTypes.INTEGER,
  updated_at: DataTypes.DATE,
  responded_by: DataTypes.INTEGER,
  responded_at: DataTypes.DATE,
  cancelled_by: DataTypes.INTEGER,
  cancelled_at: DataTypes.DATE,
  changes_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: "leave_logs", timestamps: false });

// Each row is a snapshot: created / updated / responded / cancelled as of this change.
// An edit sends the leave back to Pending, so it clears responded and cancelled.
const SQL = `
  INSERT INTO public.leave_logs (
    leave_request_id, request_id, status, change_of_emp, change_by_emp,
    created_by, created_at, updated_by, updated_at,
    responded_by, responded_at, cancelled_by, cancelled_at
  )
  SELECT
    lr.lr_leave_request_id, lr.request_id, $2::varchar, lr.lr_pr_id, $3::int,
    lr.lr_created_by, lr.lr_created_at,
    CASE WHEN $2::varchar = 'Updated' THEN $3::int ELSE prev.updated_by END,
    CASE WHEN $2::varchar = 'Updated' THEN now() ELSE prev.updated_at END,
    CASE WHEN $2::varchar IN ('Approved', 'Rejected') THEN $3::int
         WHEN $2::varchar = 'Updated' THEN NULL ELSE prev.responded_by END,
    CASE WHEN $2::varchar IN ('Approved', 'Rejected') THEN now()
         WHEN $2::varchar = 'Updated' THEN NULL ELSE prev.responded_at END,
    CASE WHEN $2::varchar = 'Cancelled' THEN $3::int END,
    CASE WHEN $2::varchar = 'Cancelled' THEN now() END
  FROM public.leave_requests lr
  LEFT JOIN LATERAL (
    SELECT * FROM public.leave_logs
    WHERE leave_request_id = lr.lr_leave_request_id
    ORDER BY log_no DESC LIMIT 1
  ) prev ON TRUE
  WHERE lr.lr_leave_request_id = $1::int`;

// client = the pg client from withTransaction, so the log commits or rolls back with the leave
const writeLeaveLog = (client, leaveRequestId, status, actorId) =>
  client.query(SQL, [leaveRequestId, status, actorId]);

module.exports = { LeaveLog, writeLeaveLog };