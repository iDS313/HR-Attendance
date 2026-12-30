// Put this next to audit.js
const { sequelize } = require("./db/SequelizeDB");

const SQL = `
  INSERT INTO public.regularization_logs
    (regularization_id, status, action_level, change_of_emp, change_by_emp)
  VALUES (
    $1::int, $2::varchar, $3::varchar,
    CASE WHEN $2::varchar = 'Created' THEN $4::int
         ELSE (SELECT change_of_emp FROM public.regularization_logs
               WHERE regularization_id = $1::int AND status = 'Created'
               ORDER BY log_no DESC LIMIT 1)
    END,
    $4::int
  )`;

// "APPROVE" / "APPROVED" -> Approved, "REJECT" / "REJECTED" -> Rejected
const actionStatus = (action) => {
  const value = String(action || "").toUpperCase();
  if (value.startsWith("APPROV")) return "Approved";
  if (value.startsWith("REJECT")) return "Rejected";
  if (value.startsWith("CANCEL")) return "Cancelled";
  return null;
};

// Runs after the service has saved, so a logging error must not fail the request
const logRegularization = async (id, status, level, actorId) => {
  try {
    if (!Number(id) || !status) {
      console.warn(`[REG LOG SKIPPED] id=${id} status=${status} level=${level}`);
      return;
    }
    await sequelize.query(SQL, { bind: [Number(id), status, level, actorId] });
  } catch (error) {
    console.error(`[REG LOG ERROR] id=${id} status=${status}`, error.message);
  }
};

module.exports = { logRegularization, actionStatus };