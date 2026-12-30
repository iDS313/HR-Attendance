const { db } = require("../db/connectDB");
const { errorResponse, handleDbError } = require("../utils/response");
const { getLoggedInPrId } = require("./leaveProcessController");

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

const FROM = `
FROM public.regularization_logs l
  LEFT JOIN public.attendance_regularization ar ON ar.ar_id = l.regularization_id
  LEFT JOIN public.personal emp ON emp.pr_id = l.change_of_emp
  LEFT JOIN public.personal actor ON actor.pr_id = l.change_by_emp`;

const empCode = (column) =>
  `(SELECT o.or_emp_id FROM public.organizations o WHERE o.pr_id = ${column} ORDER BY o.or_id DESC LIMIT 1)`;

const SELECT = `
  SELECT l.*, ar.ar_request_id,
         NULLIF(CONCAT_WS(' ', emp.pr_first_name, emp.pr_last_name), '') AS employee_name,
         ${empCode("l.change_of_emp")} AS employee_emp_id,
         NULLIF(CONCAT_WS(' ', actor.pr_first_name, actor.pr_last_name), '') AS changed_by_name,
         ${empCode("l.change_by_emp")} AS changed_by_emp_id
  ${FROM}`;

// GET /api/regularization-logs?page=1&limit=10&regularization_id=1&status=Approved&level=HR&pr_id=5&search=LG&from=2026-12-01&to=2026-12-31
exports.getRegularizationLogs = async (req, res) => {
  try {
    if (!(await isAdmin(getLoggedInPrId(req)))) {
      return errorResponse(res, "Only admins can view regularization logs.", 403);
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 1000);
    const { regularization_id, status, level, pr_id, search, from, to } = req.query;

    for (const value of [from, to]) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return errorResponse(res, "Dates must be in YYYY-MM-DD format.", 400);
      }
    }
    for (const value of [pr_id, regularization_id]) {
      if (value && !/^\d+$/.test(value)) {
        return errorResponse(res, "pr_id and regularization_id must be numbers.", 400);
      }
    }

    const params = [];
    const where = ["1 = 1"];
    const add = (value, condition) => {
      params.push(value);
      where.push(condition(`$${params.length}`));
    };

    if (regularization_id) add(Number(regularization_id), (p) => `l.regularization_id = ${p}`);
    if (status) add(status, (p) => `LOWER(l.status) = LOWER(${p})`);
    if (level) add(level, (p) => `LOWER(l.action_level) = LOWER(${p})`);
    if (pr_id) add(Number(pr_id), (p) => `l.change_of_emp = ${p}`);
    if (search) {
      add(`%${search}%`, (p) =>
        `(l.log_serial_id ILIKE ${p} OR ar.ar_request_id ILIKE ${p} OR CONCAT_WS(' ', emp.pr_first_name, emp.pr_last_name) ILIKE ${p})`);
    }
    if (from) add(from, (p) => `(l.changes_at AT TIME ZONE 'Asia/Kolkata')::date >= ${p}::date`);
    if (to) add(to, (p) => `(l.changes_at AT TIME ZONE 'Asia/Kolkata')::date <= ${p}::date`);

    const clause = `WHERE ${where.join(" AND ")}`;
    const count = await db.query(`SELECT COUNT(*) AS total ${FROM} ${clause}`, params);
    const { rows } = await db.query(
      `${SELECT} ${clause} ORDER BY l.log_no DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]
    );

    const total = Number(count.rows[0].total);
    return res.status(200).json({
      success: true,
      total,
      page,
      limit,
      total_pages: Math.ceil(total / limit),
      data: rows.map((row) => ({
        log_no: Number(row.log_no),
        log_serial_id: row.log_serial_id,
        regularization_id: row.regularization_id,
        request_id: row.ar_request_id,
        profile: "Regularization",
        status: row.status,
        action_level: row.action_level,
        employee: row.change_of_emp == null ? null : {
          pr_id: row.change_of_emp,
          name: row.employee_name,
          emp_id: row.employee_emp_id,
        },
        changed_by: row.change_by_emp == null ? null : {
          pr_id: row.change_by_emp,
          name: row.changed_by_name,
          emp_id: row.changed_by_emp_id,
        },
        changed_at:
          new Date(row.changes_at).toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" }) + " +05:30",
      })),
    });
  } catch (error) {
    return handleDbError(res, error);
  }
};
