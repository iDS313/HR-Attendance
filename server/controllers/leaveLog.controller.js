const { db } = require("../db/connectDB");
const { errorResponse, handleDbError } = require("../utils/response");
const { getLoggedInPrId } = require("./leaveController"); // adjust to your file name

const isAdmin = async (prId) => {
  const { rows } = await db.query(
    `SELECT 1 FROM public.user_role_relation urr
     INNER JOIN public.usr_role_master rm ON rm.rm_role_id = urr.rl_role_id
     WHERE urr.pr_id = $1 AND UPPER(TRIM(rm.rm_role_name)) IN ('SUPER-ADMIN', 'HR-ADMIN')
     LIMIT 1`,
    [prId]
  );
  return rows.length > 0;
};

const ist = (column) =>
  `TO_CHAR(${column} AT TIME ZONE 'Asia/Kolkata', 'DD-MM-YYYY HH12:MI AM')`;

const fullName = (alias) => `NULLIF(CONCAT_WS(' ', ${alias}.pr_first_name, ${alias}.pr_last_name), '')`;

const FROM = `
  FROM public.leave_logs l
  LEFT JOIN public.leave_requests lr ON lr.lr_leave_request_id = l.leave_request_id
  LEFT JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
  LEFT JOIN public.personal emp ON emp.pr_id = l.change_of_emp`;

const SELECT = `
  SELECT l.log_no, l.log_serial_id, l.leave_request_id, l.request_id, l.status,
         lt.lt_leave_type_name AS leave_type,
         l.change_of_emp, ${fullName("emp")} AS change_of_emp_name,
         l.change_by_emp, ${fullName("act")} AS change_by_emp_name,
         l.created_by, ${fullName("cr")} AS created_by_name, ${ist("l.created_at")} AS created_at,
         l.updated_by, ${fullName("up")} AS updated_by_name, ${ist("l.updated_at")} AS updated_at,
         l.responded_by, ${fullName("re")} AS responded_by_name, ${ist("l.responded_at")} AS responded_at,
         l.cancelled_by, ${fullName("ca")} AS cancelled_by_name, ${ist("l.cancelled_at")} AS cancelled_at,
         ${ist("l.changes_at")} AS changes_at
  ${FROM}
  LEFT JOIN public.personal act ON act.pr_id = l.change_by_emp
  LEFT JOIN public.personal cr ON cr.pr_id = l.created_by
  LEFT JOIN public.personal up ON up.pr_id = l.updated_by
  LEFT JOIN public.personal re ON re.pr_id = l.responded_by
  LEFT JOIN public.personal ca ON ca.pr_id = l.cancelled_by`;

// GET /api/leave-logs?page=1&limit=10&status=Approved&pr_id=5&search=IHR&from=2026-12-01&to=2026-12-31
exports.getLeaveLogs = async (req, res) => {
  try {
    if (!(await isAdmin(getLoggedInPrId(req)))) {
      return errorResponse(res, "Only admins can view leave logs.", 403);
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 1000);
    const { status, pr_id, search, from, to } = req.query;

    for (const value of [from, to]) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return errorResponse(res, "Dates must be in YYYY-MM-DD format.", 400);
      }
    }
    if (pr_id && !/^\d+$/.test(pr_id)) {
      return errorResponse(res, "Valid pr_id is required.", 400);
    }

    const params = [];
    const where = ["1 = 1"];
    const add = (value, condition) => {
      params.push(value);
      where.push(condition(`$${params.length}`));
    };

    if (status) add(status, (p) => `LOWER(l.status) = LOWER(${p})`);
    if (pr_id) add(Number(pr_id), (p) => `l.change_of_emp = ${p}`);
    if (search) {
      add(`%${search}%`, (p) =>
        `(l.log_serial_id ILIKE ${p} OR l.request_id ILIKE ${p} OR CONCAT_WS(' ', emp.pr_first_name, emp.pr_last_name) ILIKE ${p})`);
    }
    if (from) add(from, (p) => `(l.changes_at AT TIME ZONE 'Asia/Kolkata')::date >= ${p}::date`);
    if (to) add(to, (p) => `(l.changes_at AT TIME ZONE 'Asia/Kolkata')::date <= ${p}::date`);

    const clause = `WHERE ${where.join(" AND ")}`;
    const count = await db.query(`SELECT COUNT(*) AS total ${FROM} ${clause}`, params);
    const { rows } = await db.query(
      `${SELECT} ${clause} ORDER BY l.log_no DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]
    );

    const totalRecords = Number(count.rows[0].total);
    return res.status(200).json({
      success: true,
      data: rows,
      pagination: { page, limit, totalRecords, totalPages: Math.ceil(totalRecords / limit) },
    });
  } catch (error) {
    return handleDbError(res, error);
  }
};

// GET /api/leave-logs/:leaveRequestId  (history of one leave)
exports.getLeaveLogHistory = async (req, res) => {
  try {
    const prId = getLoggedInPrId(req);
    const id = Number(req.params.leaveRequestId);
    if (!Number.isInteger(id) || id <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }

    const leave = await db.query(
      `SELECT lr_pr_id, lr_reporting_to FROM public.leave_requests WHERE lr_leave_request_id = $1`,
      [id]
    );
    if (!leave.rows.length) return errorResponse(res, "Leave request not found.", 404);

    const { lr_pr_id, lr_reporting_to } = leave.rows[0];
    const allowed =
      [lr_pr_id, lr_reporting_to].map(Number).includes(prId) || (await isAdmin(prId));
    if (!allowed) return errorResponse(res, "You are not authorized to view these logs.", 403);

    const { rows } = await db.query(
      `${SELECT} WHERE l.leave_request_id = $1 ORDER BY l.log_no DESC`,
      [id]
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (error) {
    return handleDbError(res, error);
  }
};