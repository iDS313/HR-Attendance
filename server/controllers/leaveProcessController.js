const { db } = require("../db/connectDB");
require("dotenv").config();
const { getDeviceAttendance } = require("../services/zk.service");
const sendEmail = require("../utils/mailer");
const {
  successResponse,
  errorResponse,
  paginatedResponse,
  handleDbError,
} = require("../utils/response");
const { getPaginationParams } = require("../utils/pagination");

const { Op, literal, QueryTypes, Sequelize } = require("sequelize");
const models = require("../models");
const { sequelize } = require("../db/SequelizeDB");
const approvalService = require("../services/approvalService");

const {
  Personal,
  Organizations,
  LeaveTypes,
  LeaveStatus,
  LeaveQuota,
  LeaveRequests,
  CompaniesMaster,
  EmployeeTypeMaster,
  UserRoleRelation,
  UsrRoleMaster,
} = models;

const CARRY_FORWARD_PERCENTAGE = 0.5;

const formatDateTime = (value) => {
  if (!value) return "-";
  const date = new Date(value);
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${day}-${month}-${year}:${hours}:${minutes}`;
};

function getLoggedInPrId(req) {
  const prId =
    req.user?.pr_id ?? req.user?.Pr_Id ?? req.user?.user_id ?? req.user?.id;
  if (!prId) {
    const error = new Error("Employee information not found in JWT token.");
    error.statusCode = 401;
    throw error;
  }
  const parsedPrId = Number(prId);
  if (!Number.isInteger(parsedPrId) || parsedPrId <= 0) {
    const error = new Error("Invalid employee information in JWT token.");
    error.statusCode = 401;
    throw error;
  }
  return parsedPrId;
}

function hasAdminRole(req) {
  const roles = Array.isArray(req.user?.role) ? req.user.role : [req.user?.role];
  return roles.some((role) =>
    ["HR-ADMIN", "SUPER-ADMIN"].includes(String(role || "").trim().toUpperCase())
  );
}

function assertSelfOrAdmin(req, targetPrId) {
  if (Number(targetPrId) !== getLoggedInPrId(req) && !hasAdminRole(req)) {
    const error = new Error("You are not authorized to access this employee's leave data.");
    error.statusCode = 403;
    throw error;
  }
}

function isValidDate(dateString) {
  if (
    !dateString ||
    typeof dateString !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(dateString)
  ) {
    return false;
  }
  const date = new Date(`${dateString}T00:00:00Z`);
  return (
    !isNaN(date.getTime()) && date.toISOString().slice(0, 10) === dateString
  );
}

function validateYear(year) {
  const parsedYear = Number(year);
  if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
    return null;
  }
  return parsedYear;
}

async function withTransaction(callback) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function withApprovalTransaction(callback) {
  return sequelize.transaction(async (transaction) => {
    const client = {
      query: async (sql, values = []) => {
        const [rows, metadata] = await sequelize.query(sql, {
          bind: values,
          transaction,
        });
        return {
          rows,
          rowCount: metadata.rowCount ?? rows.length,
        };
      },
    };
    return callback(client, transaction);
  });
}

async function getLeaveStatusId(client, statusName) {
  const result = await client.query(
    `SELECT ls_leave_status_id FROM public.leave_status WHERE LOWER(ls_leave_status_name) = LOWER($1) AND ls_is_active = TRUE LIMIT 1`,
    [statusName]
  );
  if (result.rows.length === 0) {
    const error = new Error(`Leave status '${statusName}' is not configured.`);
    error.statusCode = 500;
    throw error;
  }
  return result.rows[0].ls_leave_status_id;
}

async function getEmployee(client, prId) {
  const result = await client.query(
    `SELECT o.or_id AS or_id, o.pr_id AS pr_id, o.or_emp_id AS employee_id, o.or_organization_name AS employee_name, o.or_is_active AS is_active, o.or_employee_type_id AS employee_type_id, o.or_reporting_to_id AS reporting_to_id, o.or_department_id AS department_id, o.or_designation_id AS designation_id, o.or_joining_date AS joining_date FROM public.organizations o WHERE o.pr_id = $1 LIMIT 1`,
    [prId]
  );
  if (result.rows.length === 0) {
    const error = new Error("Employee not found.");
    error.statusCode = 404;
    throw error;
  }
  const employee = result.rows[0];
  if (employee.is_active !== true) {
    const error = new Error("Employee is inactive.");
    error.statusCode = 400;
    throw error;
  }
  if (!employee.employee_type_id) {
    const error = new Error("Employee type is not assigned.");
    error.statusCode = 400;
    throw error;
  }
  return employee;
}

async function getEmployeeType(client, employeeTypeId) {
  const result = await client.query(
    `SELECT employee_type_id, employee_type_name, is_active FROM public.employee_type_master WHERE employee_type_id = $1 LIMIT 1`,
    [employeeTypeId]
  );
  if (result.rows.length === 0) {
    const error = new Error("Employee type not found.");
    error.statusCode = 400;
    throw error;
  }
  if (result.rows[0].is_active !== true) {
    const error = new Error("Employee type is inactive.");
    error.statusCode = 400;
    throw error;
  }
  return result.rows[0];
}

async function getApplicableLeaveType(client, prId, leaveTypeId, fromDate, toDate) {
  const employee = await getEmployee(client, prId);
  await getEmployeeType(client, employee.employee_type_id);
  const result = await client.query(
    `SELECT lt.lt_leave_type_id, lt.lt_leave_type_code, lt.lt_leave_type_name, lt.lt_total_days_per_year, lt.lt_is_paid, lt.lt_from_date, lt.lt_to_date, lt.lt_emptype FROM public.leave_types lt WHERE lt.lt_leave_type_id = $1 AND lt.lt_emptype = $2 AND lt.lt_is_active = TRUE AND (lt.lt_from_date IS NULL OR lt.lt_from_date <= $3) AND (lt.lt_to_date IS NULL OR lt.lt_to_date >= $4) LIMIT 1`,
    [leaveTypeId, employee.employee_type_id, fromDate, toDate]
  );
  if (result.rows.length === 0) {
    const error = new Error("Selected leave type is not available for this employee type.");
    error.statusCode = 400;
    throw error;
  }
  return result.rows[0];
}

async function ensureEmployeeQuota(client, prId, year, createdBy) {
  const employee = await getEmployee(client, prId);

  const leaveTypesResult = await client.query(
    `SELECT lt.lt_leave_type_id, lt.lt_leave_type_code, lt.lt_leave_type_name, COALESCE(lt.lt_total_days_per_year, 0) AS lt_total_days_per_year, COALESCE(lt.lt_is_paid, FALSE) AS lt_is_paid, lt.lt_emptype FROM public.leave_types lt WHERE lt.lt_emptype = $1 AND lt.lt_is_active = TRUE AND (lt.lt_from_date IS NULL OR lt.lt_from_date <= make_date($2, 12, 31)) AND (lt.lt_to_date IS NULL OR lt.lt_to_date >= make_date($2, 1, 1)) ORDER BY lt.lt_leave_type_id`,
    [employee.employee_type_id, year]
  );

  for (const leaveType of leaveTypesResult.rows) {
    const existingQuotaResult = await client.query(
      `SELECT lq_id FROM public.leave_quota WHERE lq_pr_id = $1 AND lq_leave_type_id = $2 AND lq_leave_year = $3 LIMIT 1`,
      [prId, leaveType.lt_leave_type_id, year]
    );

    if (existingQuotaResult.rows.length > 0) {
      continue;
    }

    const isPaid = Boolean(leaveType.lt_is_paid);
    const masterDays = Number(leaveType.lt_total_days_per_year) || 0;
    const allocatedDays = isPaid ? masterDays : 0;
    let carryForwardDays = 0;

    if (isPaid) {
      const previousYear = year - 1;
      const previousQuotaResult = await client.query(
        `SELECT COALESCE(lq_allocated_days, 0) AS allocated_days, COALESCE(lq_carry_forward_days, 0) AS carry_forward_days, COALESCE(lq_used_days, 0) AS used_days, COALESCE(lq_pending_days, 0) AS pending_days FROM public.leave_quota WHERE lq_pr_id = $1 AND lq_leave_type_id = $2 AND lq_leave_year = $3 LIMIT 1`,
        [prId, leaveType.lt_leave_type_id, previousYear]
      );

      if (previousQuotaResult.rows.length > 0) {
        const previous = previousQuotaResult.rows[0];
        const previousAvailable = Math.max(
          Number(previous.allocated_days || 0) +
            Number(previous.carry_forward_days || 0) -
            Number(previous.used_days || 0) -
            Number(previous.pending_days || 0),
          0
        );
        carryForwardDays = Math.floor(previousAvailable * CARRY_FORWARD_PERCENTAGE);
      }
    }

    await client.query(
      `INSERT INTO public.leave_quota (lq_pr_id, lq_leave_type_id, lq_emptype, lq_leave_year, lq_allocated_days, lq_carry_forward_days, lq_used_days, lq_pending_days, lq_created_at, lq_created_by) VALUES ($1, $2, $3, $4, $5, $6, 0, 0, CURRENT_TIMESTAMP, $7) ON CONFLICT (lq_pr_id, lq_leave_type_id, lq_leave_year) DO NOTHING`,
      [
        prId,
        leaveType.lt_leave_type_id,
        employee.employee_type_id,
        year,
        allocatedDays,
        carryForwardDays,
        createdBy || prId,
      ]
    );
  }

  return {
    pr_id: prId,
    employee_type_id: employee.employee_type_id,
    year,
    leave_types: leaveTypesResult.rows.length,
  };
}

exports.getMyLeaveSummary = async (req, res) => {
  try {
    const loggedInPrId = getLoggedInPrId(req);
    const prId = req.query.pr_id ? Number(req.query.pr_id) : loggedInPrId;

    if (!Number.isInteger(prId) || prId <= 0) {
      return errorResponse(res, "Valid pr_id is required.", 400);
    }
    assertSelfOrAdmin(req, prId);

    const year = validateYear(req.query.year) || new Date().getFullYear();

    const result = await db.query(
      `SELECT $1::integer AS pr_id, $2::integer AS leave_year, COALESCE(q.total_allocated_days, 0) AS total_allocated_days, COALESCE(q.total_carry_forward_days, 0) AS total_carry_forward_days, COALESCE(q.total_pending_days, 0) AS total_pending_days, COALESCE(q.total_used_days, 0) AS total_used_days, GREATEST(COALESCE(q.total_allocated_days, 0) + COALESCE(q.total_carry_forward_days, 0) - COALESCE(q.total_used_days, 0) - COALESCE(q.total_pending_days, 0), 0) AS remaining_days, COALESCE(r.total_requests, 0) AS total_requests, COALESCE(r.pending_requests, 0) AS pending_requests, COALESCE(r.approved_requests, 0) AS approved_requests, COALESCE(r.rejected_requests, 0) AS rejected_requests, COALESCE(r.cancelled_requests, 0) AS cancelled_requests, COALESCE(u.total_unpaid_leave_days, 0) AS total_unpaid_leave_days
      FROM (SELECT lq.lq_leave_year AS leave_year, SUM(COALESCE(lq.lq_allocated_days, 0)) AS total_allocated_days, SUM(COALESCE(lq.lq_carry_forward_days, 0)) AS total_carry_forward_days, SUM(COALESCE(lq.lq_pending_days, 0)) AS total_pending_days, SUM(COALESCE(lq.lq_used_days, 0)) AS total_used_days FROM public.leave_quota lq INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lq.lq_leave_type_id WHERE lq.lq_pr_id = $1 AND lq.lq_leave_year = $2 AND lt.lt_leave_type_code = 'PL' GROUP BY lq.lq_leave_year) q
      CROSS JOIN (SELECT COUNT(*) AS total_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'pending') AS pending_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'approved') AS approved_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'rejected') AS rejected_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'cancelled') AS cancelled_requests FROM public.leave_requests lr INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id WHERE lr.lr_pr_id = $1 AND EXTRACT(YEAR FROM lr.lr_from_date) = $2) r
      CROSS JOIN (SELECT SUM(COALESCE(lq.lq_used_days, 0)) AS total_unpaid_leave_days FROM public.leave_quota lq INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lq.lq_leave_type_id WHERE lq.lq_pr_id = $1 AND lq.lq_leave_year = $2 AND lt.lt_leave_type_code = 'LWP') u`,
      [prId, year]
    );

    return successResponse(res, 200, result.rows[0], "Leave summary fetched successfully.");
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message, error.code);
    return handleDbError(res, error);
  }
};

exports.getAllEmployeesLeaveSummary = async (req, res) => {
  try {
    if (!hasAdminRole(req)) {
      return errorResponse(res, 403, "Administrator access is required.");
    }
    const year = validateYear(req.query.year) || new Date().getFullYear();
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.max(Number(req.query.limit) || 10, 1);
    const offset = (page - 1) * limit;

    const total = await Organizations.count({ where: { or_is_active: true } });
    const totalPages = Math.ceil(total / limit);

    const result = await db.query(
      `WITH employee_data AS (
        SELECT o.or_id, o.pr_id, o.or_emp_id, o.or_official_email, o.or_official_contact, o.or_is_active, o.or_employee_type_id, o.or_reporting_location_id, o.or_organization_email, o.or_reporting_to_id, o.or_department_id, o.or_designation_id, o.or_joining_date, o.or_leaving_date, o.or_created_at, o.or_updated_at, o.or_created_by, o.or_updated_by, p.pr_email, p.pr_first_name, p.pr_last_name, p.pr_dob, p.pr_contact, p.pr_gender_id, p.pr_blood_group_id, p.pr_marital_status_id, p.pr_nationality_id, p.pr_profile_image, p.pr_is_active, p.pr_created_at AS personal_created_at, p.pr_updated_at AS personal_updated_at, p.pr_created_by AS personal_created_by, p.pr_updated_by AS personal_updated_by
        FROM public.organizations o LEFT JOIN public.personal p ON p.pr_id = o.pr_id WHERE o.or_is_active = TRUE
      ),
      quota_summary AS (
        SELECT lq.lq_pr_id AS pr_id, SUM(COALESCE(lq.lq_allocated_days, 0)) AS total_allocated_days, SUM(COALESCE(lq.lq_carry_forward_days, 0)) AS total_carry_forward_days, SUM(COALESCE(lq.lq_pending_days, 0)) AS total_pending_days, SUM(COALESCE(lq.lq_used_days, 0)) AS total_used_days
        FROM public.leave_quota lq INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lq.lq_leave_type_id WHERE lq.lq_leave_year = $1 AND lt.lt_leave_type_code = 'PL' GROUP BY lq.lq_pr_id
      ),
      request_summary AS (
        SELECT lr.lr_pr_id AS pr_id, COUNT(*) AS total_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'pending') AS pending_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'approved') AS approved_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'rejected') AS rejected_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'cancelled') AS cancelled_requests
        FROM public.leave_requests lr INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id WHERE EXTRACT(YEAR FROM lr.lr_from_date) = $1 GROUP BY lr.lr_pr_id
      ),
      unpaid_summary AS (
        SELECT lq.lq_pr_id AS pr_id, SUM(COALESCE(lq.lq_used_days, 0)) AS total_unpaid_leave_days
        FROM public.leave_quota lq INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lq.lq_leave_type_id WHERE lq.lq_leave_year = $1 AND lt.lt_leave_type_code = 'LWP' GROUP BY lq.lq_pr_id
      )
      SELECT e.*, COALESCE(q.total_allocated_days, 0) AS total_allocated_days, COALESCE(q.total_carry_forward_days, 0) AS total_carry_forward_days, COALESCE(q.total_pending_days, 0) AS total_pending_days, COALESCE(q.total_used_days, 0) AS total_used_days,
      GREATEST(COALESCE(q.total_allocated_days, 0) + COALESCE(q.total_carry_forward_days, 0) - COALESCE(q.total_used_days, 0) - COALESCE(q.total_pending_days, 0), 0) AS remaining_days,
      COALESCE(r.total_requests, 0) AS total_requests, COALESCE(r.pending_requests, 0) AS pending_requests, COALESCE(r.approved_requests, 0) AS approved_requests, COALESCE(r.rejected_requests, 0) AS rejected_requests, COALESCE(r.cancelled_requests, 0) AS cancelled_requests,
      COALESCE(u.total_unpaid_leave_days, 0) AS total_unpaid_leave_days
      FROM employee_data e LEFT JOIN quota_summary q ON q.pr_id = e.pr_id LEFT JOIN request_summary r ON r.pr_id = e.pr_id LEFT JOIN unpaid_summary u ON u.pr_id = e.pr_id
      ORDER BY e.or_id DESC LIMIT $2 OFFSET $3`,
      [year, limit, offset]
    );

    return successResponse(
      res,
      200,
      {
        year,
        employees: result.rows,
        pagination: {
          page,
          limit,
          total,
          total_pages: totalPages,
          has_next_page: page < totalPages,
          has_previous_page: page > 1,
        },
      },
      "Employees leave summary fetched successfully."
    );
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message, error.code);
    return handleDbError(res, error);
  }
};

exports.getMyLeaveTypes = async (req, res) => {
  try {
    const prId = getLoggedInPrId(req);
    const year = validateYear(req.query.year) || new Date().getFullYear();
    const result = await withTransaction(async (client) => {
      const employee = await getEmployee(client, prId);
      await ensureEmployeeQuota(client, prId, year, prId);
      const leaveTypesResult = await client.query(
        `SELECT lt.lt_leave_type_id, lt.lt_leave_type_code, lt.lt_leave_type_name, lt.lt_total_days_per_year, lt.lt_is_paid, lq.lq_allocated_days, lq.lq_carry_forward_days, lq.lq_used_days, lq.lq_pending_days, (lq.lq_allocated_days + lq.lq_carry_forward_days - lq.lq_used_days - lq.lq_pending_days) AS available_days FROM public.leave_types lt INNER JOIN public.leave_quota lq ON lq.lq_leave_type_id = lt.lt_leave_type_id AND lq.lq_pr_id = $1 AND lq.lq_leave_year = $2 WHERE lt.lt_emptype = $3 AND lt.lt_is_active = TRUE ORDER BY lt.lt_leave_type_name`,
        [prId, year, employee.employee_type_id]
      );
      return { year, employee_type_id: employee.employee_type_id, leave_types: leaveTypesResult.rows };
    });
    return successResponse(res, 200, result, "Leave types fetched successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getMyLeaveBalance = async (req, res) => {
  try {
    const prId = getLoggedInPrId(req);
    const year = validateYear(req.query.year) || new Date().getFullYear();
    const result = await withTransaction(async (client) => {
      const employee = await getEmployee(client, prId);
      await ensureEmployeeQuota(client, prId, year, prId);
      const balanceResult = await client.query(
        `SELECT lq.lq_id, lq.lq_pr_id, lq.lq_leave_type_id, lq.lq_emptype, lq.lq_leave_year, lt.lt_leave_type_code, lt.lt_leave_type_name, lt.lt_is_paid, lq.lq_allocated_days, lq.lq_carry_forward_days, lq.lq_used_days, lq.lq_pending_days, (lq.lq_allocated_days + lq.lq_carry_forward_days - lq.lq_used_days - lq.lq_pending_days) AS lq_available_days FROM public.leave_quota lq INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lq.lq_leave_type_id WHERE lq.lq_pr_id = $1 AND lq.lq_leave_year = $2 ORDER BY lt.lt_leave_type_name`,
        [prId, year]
      );
      return { year, employee_type_id: employee.employee_type_id, balance: balanceResult.rows };
    });
    return successResponse(res, 200, result, "Leave balance fetched successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};

const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/;

const calculateTotalDays = (fromDate, toDate, leaveTypeCode, isHalfDay = false) => {
  const code = String(leaveTypeCode || "").trim().toUpperCase();

  if (isHalfDay) {
    const day = new Date(`${fromDate}T00:00:00`);
    if (code === "PL" && day.getDay() === 0) return 0; // Sunday not counted
    return 0.5;
  }

  const start = new Date(`${fromDate}T00:00:00`);
  const end = new Date(`${toDate}T00:00:00`);
  let totalDays = 0;
  for (let current = new Date(start); current <= end; current.setDate(current.getDate() + 1)) {
    if (code === "PL" && current.getDay() === 0) continue;
    totalDays++;
  }
  return totalDays;
};

function parseHalfDayInput(body, fromDate, toDate) {
  const isHalfDay = body.is_half_day === true || body.is_half_day === "true";

  if (!isHalfDay) {
    return { isHalfDay: false, halfDay: null, fromTime: null, toTime: null };
  }

  const fail = (msg) => {
    const error = new Error(msg);
    error.statusCode = 400;
    throw error;
  };

  if (fromDate !== toDate) fail("Half day leave must have the same from_date and to_date.");
  if (!TIME_REGEX.test(body.from_time || "")) fail("Valid from_time (HH:mm) is required for half day leave.");
  if (!TIME_REGEX.test(body.to_time || "")) fail("Valid to_time (HH:mm) is required for half day leave.");

  const fromTime = body.from_time.slice(0, 5);
  const toTime = body.to_time.slice(0, 5);

  if (fromTime >= toTime) fail("to_time must be greater than from_time.");

  let halfDay = body.half_day ? String(body.half_day).trim().toUpperCase() : null;
  if (halfDay && !["FIRST_HALF", "SECOND_HALF"].includes(halfDay)) {
    fail("half_day must be FIRST_HALF or SECOND_HALF.");
  }
  if (!halfDay) halfDay = fromTime < "13:00" ? "FIRST_HALF" : "SECOND_HALF";

  return { isHalfDay: true, halfDay, fromTime, toTime };
}

function formatDDMMYYYY(dateStr) {
  if (!dateStr) return "";
  const [year, month, day] = dateStr.split("-");
  return `${day}-${month}-${year}`;
}
const validatePastLeaveDates = async (client, empId, fromDate, toDate, isHalfDay) => {
  const { rows } = await client.query(
    `SELECT TO_CHAR(d.day, 'DD-MM-YYYY') AS date_text,
            d.day::date = t.today AS is_today,
            LOWER(TRIM(s.status_name)) AS status,
            da.punch_in IS NOT NULL AS has_punch_in,
            da.punch_in IS NOT NULL AND da.punch_out IS NULL AS is_single_punch
     FROM (SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date AS today) t
     CROSS JOIN LATERAL generate_series(
            $2::date,
            LEAST($3::date, t.today),
            INTERVAL '1 day'
          ) AS d(day)
     LEFT JOIN public.daily_attendance da
       ON da.emp_id = TRIM($1)
      AND da.attendance_date = d.day::date
      AND da.is_current = TRUE
     LEFT JOIN public.attendence_status s ON s.id = da.status_id
     ORDER BY d.day`,
    [empId, fromDate, toDate]
  );

  const fail = (message) => {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
  };

  for (const row of rows) {
    const { date_text, status } = row;

    if (status === "holiday" || status === "weekly off") continue;
    if (status === "absent") continue;
    // today with no punch yet
    if (row.is_today && !row.has_punch_in) continue;

    // today with a single punch, or a half-day attendance: half-day leave only
    if ((row.is_today && row.is_single_punch) || status === "half day") {
      if (!isHalfDay) fail(`Only half-day leave can be applied for ${date_text}.`);
      continue;
    }

    fail(
      `Leave cannot be applied for ${date_text}. Attendance is already marked as '${status || "not available"}'.`
    );
  }
};
exports.applyLeave = async (req, res) => {
  console.log("applyLeave called with body:", req.body);
  try {
    const prId = getLoggedInPrId(req);
    const { leave_type_id, from_date, to_date, reason } = req.body;
    const leaveTypeId = Number(leave_type_id);

    let half;
    try {
      half = parseHalfDayInput(req.body, from_date, to_date);
    } catch (e) {
      return errorResponse(res, e.message, e.statusCode || 400);
                }

    if (!Number.isInteger(leaveTypeId) || leaveTypeId <= 0) {
      return errorResponse(res, "Valid leave_type_id is required.", 400);
    }
    if (!isValidDate(from_date)) {
      return errorResponse(res, "Valid from_date is required in YYYY-MM-DD format.", 400);
    }
    if (!isValidDate(to_date)) {
      return errorResponse(res, "Valid to_date is required in YYYY-MM-DD format.", 400);
    }
    if (from_date > to_date) {
      return errorResponse(res, "from_date cannot be greater than to_date.", 400);
    }
    if (from_date.substring(0, 4) !== to_date.substring(0, 4)) {
      return errorResponse(res, "Leave request cannot span multiple years. Please submit separate requests.", 400);
    }

    const year = Number(from_date.substring(0, 4));

    const result = await withApprovalTransaction(async (client, transaction) => {
      const employee = await getEmployee(client, prId);

       const employeeResult = await client.query(
        `SELECT o.or_id, o.pr_id, o.or_emp_id, o.or_organization_name, o.or_official_email, o.or_reporting_to_id, o.or_department_id, o.or_designation_id, p.pr_first_name, p.pr_last_name, p.pr_email FROM public.organizations o LEFT JOIN public.personal p ON p.pr_id = o.pr_id WHERE o.pr_id = $1 AND o.or_is_active = TRUE LIMIT 1`,
        [prId]
      );

      if (employeeResult.rows.length === 0) {
        const error = new Error("Employee organization information not found.");
        error.statusCode = 400;
        throw error;
      }

      const employeeDetails = employeeResult.rows[0];
      const reportingOrgId = employeeDetails.or_reporting_to_id;
      const managerResult = reportingOrgId
        ? await client.query(
            `SELECT o.or_id, o.pr_id, o.or_emp_id, o.or_organization_name, o.or_official_email, p.pr_first_name, p.pr_last_name, p.pr_email FROM public.organizations o LEFT JOIN public.personal p ON p.pr_id = o.pr_id WHERE o.or_id = $1 AND o.or_is_active = TRUE LIMIT 1`,
            [reportingOrgId]
          )
        : { rows: [] };
      const manager = managerResult.rows[0] || null;
      const reportingTo = manager?.pr_id || null;

      const employeeName = [employeeDetails.pr_first_name, employeeDetails.pr_last_name].filter(Boolean).join(" ").trim();
      const managerName = manager
        ? [manager.pr_first_name, manager.pr_last_name].filter(Boolean).join(" ").trim()
        : "Approver";
      const employeeEmail = employeeDetails.or_official_email || employeeDetails.pr_email || null;

      const leaveType = await getApplicableLeaveType(client, prId, leaveTypeId, from_date, to_date);

      if (!leaveType) {
        const error = new Error("Invalid or inactive leave type.");
        error.statusCode = 400;
        throw error;
      }

   const leaveTypeCode = String(leaveType.lt_leave_type_code || "").trim().toUpperCase();
      const totalDays = calculateTotalDays(from_date, to_date, leaveTypeCode, half.isHalfDay);

      if (totalDays <= 0) {
        const error = new Error(
          leaveTypeCode === "PL" ? "Invalid leave duration. PL leave does not count Sundays." : "Invalid leave duration."
        );
        error.statusCode = 400;
        throw error;
      }

      const isPaid = Boolean(leaveType.lt_is_paid);

      await ensureEmployeeQuota(client, prId, year, prId);

      const pendingStatusId = await getLeaveStatusId(client, "Pending");
      await validatePastLeaveDates(
  client,
  employeeDetails.or_emp_id,
  from_date,
  to_date,
  half.isHalfDay
);
    const overlapResult = await client.query(
  `SELECT lr.lr_leave_request_id,
          TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
          TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date,
          lr.lr_total_days, ls.ls_leave_status_name
   FROM public.leave_requests lr
   INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
   WHERE lr.lr_pr_id = $1
     AND lr.lr_leave_type_id = $2
     AND LOWER(ls.ls_leave_status_name) IN ('pending', 'approved')
     AND lr.lr_from_date <= $4::date
     AND lr.lr_to_date >= $3::date
     AND NOT (
           $5::boolean = TRUE
           AND lr.lr_is_half_day = TRUE
           AND lr.lr_half_day <> $6
         )
   LIMIT 1`,
  [prId, leaveTypeId, from_date, to_date, half.isHalfDay, half.halfDay]
);

      if (overlapResult.rows.length > 0) {
        const existing = overlapResult.rows[0];
        const error = new Error(
      `Leave already exists from ${formatDDMMYYYY(existing.lr_from_date)} to ${formatDDMMYYYY(existing.lr_to_date)}.`
        );
        error.statusCode = 409;
        throw error;
      }

const quotaResult = await client.query(
        `SELECT lq_id, COALESCE(lq_allocated_days, 0) AS lq_allocated_days, COALESCE(lq_carry_forward_days, 0) AS lq_carry_forward_days, COALESCE(lq_used_days, 0) AS lq_used_days, COALESCE(lq_pending_days, 0) AS lq_pending_days, (COALESCE(lq_allocated_days, 0) + COALESCE(lq_carry_forward_days, 0) - COALESCE(lq_used_days, 0) - COALESCE(lq_pending_days, 0)) AS available_days FROM public.leave_quota WHERE lq_pr_id = $1 AND lq_leave_type_id = $2 AND lq_leave_year = $3 FOR UPDATE`,
        [prId, leaveTypeId, year]
      );

      if (quotaResult.rows.length === 0) {
        const error = new Error("Leave quota could not be created.");
        error.statusCode = 400;
        throw error;
      }

      const quota = quotaResult.rows[0];
      const availableDays = Number(quota.available_days) || 0;

      if (leaveTypeCode === "PL") {
        const currentDate = new Date();
        const currentYear = currentDate.getFullYear();
        const currentMonth = currentDate.getMonth() + 1;
        let earnedPLDays = 12;

       if (year === currentYear) earnedPLDays = Math.min(currentMonth, 12);
        if (year < currentYear) earnedPLDays = 12;
        if (year > currentYear) earnedPLDays = 0;

        const usedPLDays = Number(quota.lq_used_days) || 0;
        const pendingPLDays = Number(quota.lq_pending_days) || 0;
        const utilizedPLDays = usedPLDays + pendingPLDays;
        const remainingEarnedPLDays = Math.max(0, earnedPLDays - utilizedPLDays);

        if (totalDays > remainingEarnedPLDays) {
          const error = new Error(
            `PL leave limit exceeded. Available: ${remainingEarnedPLDays} day(s), Requested: ${totalDays} day(s).`
          );
          error.statusCode = 400;
          throw error;
        }
      }

      if (isPaid && availableDays < totalDays) {
        const error = new Error(
          `Insufficient leave balance.Available: ${availableDays}, Requested: ${totalDays}. Use Unpaid Quota.`
        );
        error.statusCode = 400;
        throw error;
      }

      const maxReIdResult = await client.query(
        `SELECT COALESCE(COUNT(*), 0) + 1 AS next_request_id FROM public.leave_requests where lr_created_at::date = CURRENT_DATE;`
      );
      const nextRequestId = Number(maxReIdResult.rows[0].next_request_id);

      const currentDate = new Date();
      const day = String(currentDate.getDate()).padStart(2, "0");
      const month = String(currentDate.getMonth() + 1).padStart(2, "0");
      const currentYear = currentDate.getFullYear();
      const requestId = `IHR-${day}${month}${currentYear}-${String(nextRequestId).padStart(3, "0")}`;

      const insertResult = await client.query(
  `INSERT INTO public.leave_requests
   (lr_pr_id, lr_leave_type_id, lr_from_date, lr_to_date, lr_total_days, lr_reason,
    lr_status_id, lr_reporting_to, lr_ismailfromrequester, lr_ismailfromapprover,
    lr_applied_at, lr_created_at, lr_created_by, request_id,
    lr_is_half_day, lr_half_day, lr_from_time, lr_to_time)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,FALSE,FALSE,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,$1,$9,
           $10,$11,$12,$13)
   RETURNING *`,
  [prId, leaveTypeId, from_date, to_date, totalDays, reason || null, pendingStatusId,
   reportingTo, requestId, half.isHalfDay, half.halfDay, half.fromTime, half.toTime]
);

      const approval = await approvalService.submitForApproval({
        requestTypeCode: "LEAVE",
        requestId: insertResult.rows[0].lr_leave_request_id,
        employeePrId: prId,
        transaction,
      });

      await client.query(
        `UPDATE public.leave_quota SET lq_pending_days = COALESCE(lq_pending_days, 0) + $1, lq_updated_at = CURRENT_TIMESTAMP, lq_updated_by = $2 WHERE lq_id = $3`,
        [totalDays, prId, quota.lq_id]
      );

      return {
        request: insertResult.rows[0],
        employee: {
          pr_id: employeeDetails.pr_id,
          emp_id: employeeDetails.or_emp_id,
     name: employeeName || employeeDetails.or_emp_id || "Employee",
          email: employeeEmail,
        },
        reporting_manager: manager
          ? {
              pr_id: manager.pr_id,
              emp_id: manager.or_emp_id,
              name: managerName || manager.or_emp_id || "Manager",
              email: manager.or_official_email || manager.pr_email || null,
            }
          : null,
        employee_type_id: employee.employee_type_id,
        reporting_to: reportingTo,
        approval,
        leave_type: leaveType,
        total_days: totalDays,
        is_paid: isPaid,
        available_before: isPaid ? availableDays : null,
       available_after: isPaid ? availableDays - totalDays : null,
      };
    });

    try {
      const request = result.request;
      const employee = result.employee;
      const manager = result.reporting_manager;

      const appliedAt = (() => {
        const date = new Date(request.lr_applied_at);
        const day = String(date.getDate()).padStart(2, "0");
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const year = date.getFullYear();
        let hours = date.getHours();
        const minutes = String(date.getMinutes()).padStart(2, "0");
        const amPm = hours >= 12 ? "PM" : "AM";
        hours = hours % 12;
        hours = hours || 12;
        hours = String(hours).padStart(2, "0");
        return `${day}-${month}-${year} ${hours}:${minutes} ${amPm}`;
      })();

      const emailData = {
        manager_name: manager?.name || "Approver",
        manager_id: manager?.emp_id || manager?.pr_id || "-",
        employee_name: employee.name || "Employee",
        employee_id: employee.emp_id || employee.pr_id,
        employee_email: employee.email || "-",
        leave_request_id: request.request_id,
        leave_type: result.leave_type.lt_leave_type_name,
        leave_type_code: result.leave_type.lt_leave_type_code || "-",
        from_date: formatDateTime(request.lr_from_date),
        to_date: formatDateTime(request.lr_to_date),
        total_days: result.total_days,
        reason: request.lr_reason || "No reason provided",
        status: "Pending",
        applied_at: appliedAt,
      };

      if (manager?.email) {
        await sendEmail(
          manager.email,
          `Leave Request - ${request.request_id || employee.emp_id}`,
          "leave_request",
          emailData
        );
      }

      if (employee.email) {
        await sendEmail(employee.email, `Leave Request Submitted - ${request.request_id || employee.emp_id}`, "leave_request_employee", emailData);
      }

      const hrAdminResult = await db.query(
        `SELECT DISTINCT
          o.pr_id,
          o.or_emp_id,
          o.or_official_email,
          p.pr_first_name,
          p.pr_last_name,
          p.pr_email
        FROM public.user_role_relation urr
        INNER JOIN public.usr_role_master urm
          ON urm.rm_role_id = urr.rl_role_id
        INNER JOIN public.organizations o
          ON o.pr_id = urr.pr_id
          AND o.or_is_active = TRUE
        LEFT JOIN public.personal p
          ON p.pr_id = o.pr_id
        WHERE UPPER(TRIM(urm.rm_role_name)) = 'HR-ADMIN'
          AND o.or_official_email IS NOT NULL
          AND TRIM(o.or_official_email) <> ''`
      );

      const hrAdminEmails = [
        ...new Set(
          hrAdminResult.rows
            .map((hr) => String(hr.or_official_email || "").trim())
            .filter(Boolean)
        ),
      ];

      for (const hrAdminEmail of hrAdminEmails) {
        try {
          await sendEmail(
            hrAdminEmail,
            `Leave Request - ${
              request.request_id || employee.emp_id
            }`,
            "leave_request",
            emailData
          );

          console.log(
            `[LEAVE HR EMAIL SENT] Request=${
              request.request_id
            } HR=${hrAdminEmail}`
          );
        } catch (hrEmailError) {
          console.error(
            `[LEAVE HR EMAIL ERROR] Request=${
              request.request_id
            } HR=${hrAdminEmail}`,
            hrEmailError
          );
        }
      }

      await db.query(
        `UPDATE public.leave_requests
         SET lr_ismailfromrequester = TRUE
         WHERE lr_leave_request_id = $1`,
        [request.lr_leave_request_id]
      );

console.log(`[LEAVE EMAIL SENT] Request=${request.request_id} Manager=${manager?.email || "No direct manager email"} Employee=${employee.email || "N/A"}`);
    } catch (emailError) {
      console.error(`[LEAVE EMAIL ERROR] Request=${result.request.request_id}`, emailError);
    }

    return successResponse(res, 200, result, "Leave applied successfully.");
  } catch (error) {
  if (error.statusCode) return errorResponse(res, error.statusCode, error.message, error.code);
  return handleDbError(res, error);
}
};

exports.getMyLeaveRequests = async (req, res) => {
  try {
    const prId = req.query.pr_id ? Number(req.query.pr_id) : getLoggedInPrId(req);
    if (!Number.isInteger(prId) || prId <= 0) {
      return errorResponse(res, 400, "Valid pr_id is required.");
    }
    assertSelfOrAdmin(req, prId);

    const { page, limit, offset } = getPaginationParams(req);

    const total = await LeaveRequests.count({
      where: {
        lr_pr_id: prId,
      },
    });

    const rows = await LeaveRequests.findAll({
      where: {
        lr_pr_id: prId,
      },
      include: [
        {
          model: LeaveTypes,
          as: "leaveType",
        },
        {
          model: LeaveStatus,
          as: "status",
        },
      ],
      order: [["lr_created_at", "DESC"]],
      limit,
      offset,
    });

    const data = rows.map((r) => {
      const j = r.toJSON();

      return {
        lr_leave_request_id: j.lr_leave_request_id,
        request_id: j.request_id,
        lr_pr_id: j.lr_pr_id,
        lr_leave_type_id: j.lr_leave_type_id,

        lt_leave_type_code:
          j.leaveType?.lt_leave_type_code ?? null,

        lt_leave_type_name:
          j.leaveType?.lt_leave_type_name ?? null,

          lr_is_half_day: j.lr_is_half_day, lr_half_day: j.lr_half_day,
        lr_from_time: j.lr_from_time, lr_to_time: j.lr_to_time,
        lt_total_days_per_year:
          j.leaveType?.lt_total_days_per_year ?? null,

        lt_is_paid:
          j.leaveType?.lt_is_paid ?? null,

        lr_from_date:
          j.lr_from_date
            ? String(j.lr_from_date).slice(0, 10)
            : null,

        lr_to_date:
          j.lr_to_date
            ? String(j.lr_to_date).slice(0, 10)
            : null,

        lr_total_days: j.lr_total_days,
        lr_reason: j.lr_reason,
        lr_status_id: j.lr_status_id,

        request_status:
          j.status?.ls_leave_status_name ?? null,

        lr_ismailfromrequester:
          j.lr_ismailfromrequester,

        lr_applied_at:
          j.lr_applied_at,

        lr_approver_by:
          j.lr_approver_by,

        lr_approver_at:
          j.lr_approver_at,

        lr_approver_remark:
          j.lr_approver_remark,

        lr_ismailfromapprover:
          j.lr_ismailfromapprover,

        lr_cancelled_at:
          j.lr_cancelled_at,

        lr_cancellation_reason:
          j.lr_cancellation_reason,

        lr_created_at:
          j.lr_created_at,

        lr_created_by:
          j.lr_created_by,

        lr_updated_at:
          j.lr_updated_at,

        lr_updated_by:
          j.lr_updated_by,
      };
    });

    return res.status(200).json({
  success: true,
  message: data,
  data: total,
  pagination: limit,
});
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getLeaveRequestById = async (req, res) => {
  try {
    const prId = getLoggedInPrId(req);
    const requestId = Number(req.params.id);

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }

    const result = await LeaveRequests.findOne({
      where: { lr_leave_request_id: requestId },
      include: [
        { model: LeaveTypes, as: "leaveType" },
        { model: LeaveStatus, as: "status" },
      ],
    });

    if (!result) {
      return errorResponse(res, "Leave request not found.", 404);
    }

    const lr = result.toJSON();
    if (Number(lr.lr_pr_id) !== prId && !hasAdminRole(req)) {
      const history = await approvalService.getApprovalHistory("LEAVE", requestId);
      const wasApprover = history.some((instance) =>
        instance.steps.some((step) => Number(step.approver_pr_id) === prId)
      );
      if (!wasApprover) {
        return errorResponse(res, 403, "You are not authorized to view this leave request.");
      }
    }

    const [employeePersonal, reportingPersonal, employeeOrg, reportingOrg] = await Promise.all([
      Personal.findOne({ where: { pr_id: lr.lr_pr_id } }),
      Personal.findOne({ where: { pr_id: lr.lr_reporting_to } }),
      Organizations.findOne({ where: { pr_id: lr.lr_pr_id } }),
      Organizations.findOne({ where: { pr_id: lr.lr_reporting_to } }),
    ]);

    const payload = {
      lr_leave_request_id: lr.lr_leave_request_id,
      request_id: lr.request_id,
      pr_first_name: employeePersonal?.pr_first_name ?? null,
      pr_last_name: employeePersonal?.pr_last_name ?? null,
      emp_email: employeeOrg?.or_official_email ?? null,
      or_emp_id: employeeOrg?.or_emp_id ?? null,
      reportingemail: reportingOrg?.or_official_email ?? null,
      reportingname: reportingPersonal?.pr_first_name ?? null,
      reportingLastname: reportingPersonal?.pr_last_name ?? null,
      lr_pr_id: lr.lr_pr_id,
      lr_leave_type_id: lr.lr_leave_type_id,
      lr_from_date: lr.lr_from_date ? String(lr.lr_from_date).slice(0, 10) : null,
      lr_to_date: lr.lr_to_date ? String(lr.lr_to_date).slice(0, 10) : null,
      lr_total_days: lr.lr_total_days,
      lr_is_half_day: lr.lr_is_half_day,
      lr_half_day: lr.lr_half_day,
      lr_from_time: lr.lr_from_time,
      lr_to_time: lr.lr_to_time,
      lr_reason: lr.lr_reason,
      lr_status_id: lr.lr_status_id,
      ls_leave_status_name: lr.status?.ls_leave_status_name ?? null,
      lr_ismailfromrequester: lr.lr_ismailfromrequester,
      lr_ismailfromapprover: lr.lr_ismailfromapprover,
      lr_applied_at: lr.lr_applied_at,
      lr_approver_by: lr.lr_approver_by,
      lr_approver_at: lr.lr_approver_at,
      lr_approver_remark: lr.lr_approver_remark,
      lr_cancelled_at: lr.lr_cancelled_at,
      lr_cancellation_reason: lr.lr_cancellation_reason,
      lr_created_at: lr.lr_created_at,
      lr_updated_at: lr.lr_updated_at,
      lt_leave_type_code: lr.leaveType?.lt_leave_type_code ?? null,
      lt_leave_type_name: lr.leaveType?.lt_leave_type_name ?? null,
      lt_is_paid: lr.leaveType?.lt_is_paid ?? null,
    };

    return successResponse(res, 200, payload, "Leave request fetched successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.cancelLeave = async (req, res) => {
    try {
        const prId = getLoggedInPrId(req);
        const requestId = Number(req.params.id);
        const reason = req.body?.reason || null;

        if (!Number.isInteger(requestId) || requestId <= 0) {
            return errorResponse(
                res,
                "Valid leave request ID is required.",
                400
            );
        }

        if (!prId) {
            return errorResponse(
                res,
                "Unable to identify logged-in employee.",
                401
            );
        }

        const result = await withApprovalTransaction(async (client, transaction) => {
            const cancelledStatusId =
                await getLeaveStatusId(client, "Cancelled");

            const requestResult = await client.query(
                `
                SELECT
                    lr.*,
                    ls.ls_leave_status_name,

                    o.or_id,
                    o.pr_id,
                    o.or_emp_id AS employee_emp_id,
                    o.or_official_email AS employee_official_email,
                    o.or_organization_email AS employee_organization_email,
                    o.or_reporting_to_id,

                    p.pr_email AS employee_personal_email,
                    p.pr_first_name AS employee_first_name,
                    p.pr_last_name AS employee_last_name,

                    manager.pr_id AS manager_pr_id,
                    manager.or_emp_id AS manager_emp_id,
                    manager.or_official_email AS manager_official_email,
                    manager.or_organization_email AS manager_organization_email,

                    manager_personal.pr_email AS manager_personal_email,
                    manager_personal.pr_first_name AS manager_first_name,
                    manager_personal.pr_last_name AS manager_last_name,

                    lt.lt_leave_type_name,
                    lt.lt_leave_type_code

                FROM public.leave_requests lr

                INNER JOIN public.leave_status ls
                    ON ls.ls_leave_status_id = lr.lr_status_id

                INNER JOIN public.organizations o
                    ON o.pr_id = lr.lr_pr_id

                LEFT JOIN public.personal p
                    ON p.pr_id = lr.lr_pr_id

                INNER JOIN public.leave_types lt
                    ON lt.lt_leave_type_id = lr.lr_leave_type_id

                LEFT JOIN public.organizations manager
                    ON manager.or_id = o.or_reporting_to_id
                    AND manager.or_is_active = TRUE

                LEFT JOIN public.personal manager_personal
                    ON manager_personal.pr_id = manager.pr_id

                WHERE lr.lr_leave_request_id = $1
                  AND lr.lr_pr_id = $2

                FOR UPDATE OF lr
                `,
                [
                    requestId,
                    prId
                ]
            );

            if (requestResult.rows.length === 0) {
                const error = new Error(
                    "Leave request not found."
                );

                error.statusCode = 404;
                throw error;
            }

            const leaveRequest = requestResult.rows[0];

            const currentStatus = String(
                leaveRequest.ls_leave_status_name || ""
            ).toLowerCase();

            if (
                currentStatus !== "pending" &&
                currentStatus !== "approved"
            ) {
                const error = new Error(
                    `Leave cannot be cancelled because current status is ${leaveRequest.ls_leave_status_name}.`
                );

                error.statusCode = 400;
                throw error;
            }

            if (currentStatus === "pending") {
                const approvalInstance = await approvalService.getCurrentInstance(
                    "LEAVE",
                    requestId,
                    { transaction }
                );
                if (approvalInstance?.status === approvalService.INSTANCE_STATUS.PENDING) {
                    await approvalService.cancelWorkflow({
                        requestTypeCode: "LEAVE",
                        requestId,
                        remarks: reason || "Leave request cancelled",
                        transaction,
                    });
                }
            }

            const today = new Date()
                .toISOString()
                .slice(0, 10);

            const fromDate = String(
                leaveRequest.lr_from_date
            ).slice(0, 10);

            if (fromDate <= today) {
                const error = new Error(
                    "Leave cannot be cancelled on or after the leave start date."
                );

                error.statusCode = 400;
                throw error;
            }

            const quotaResult = await client.query(
                `
                SELECT
                    *
                FROM public.leave_quota
                WHERE lq_pr_id = $1
                  AND lq_leave_type_id = $2
                  AND lq_leave_year = EXTRACT(
                      YEAR FROM $3::date
                  )
                FOR UPDATE
                `,
                [
                    prId,
                    leaveRequest.lr_leave_type_id,
                    leaveRequest.lr_from_date
                ]
            );

            if (quotaResult.rows.length === 0) {
                const error = new Error(
                    "Leave quota not found."
                );

                error.statusCode = 400;
                throw error;
            }

            const quota = quotaResult.rows[0];

            const requestedDays = Number(
                leaveRequest.lr_total_days || 0
            );

            if (requestedDays <= 0) {
                const error = new Error(
                    "Invalid leave request days."
                );

                error.statusCode = 400;
                throw error;
            }

            const pendingBefore = Number(
                quota.lq_pending_days || 0
            );

            const usedBefore = Number(
                quota.lq_used_days || 0
            );

            let pendingAfter = pendingBefore;
            let usedAfter = usedBefore;

            if (currentStatus === "pending") {
                pendingAfter = Math.max(
                    pendingBefore - requestedDays,
                    0
                );

                await client.query(
                    `
                    UPDATE public.leave_quota
                    SET
                        lq_pending_days = $1,
                        lq_updated_at = CURRENT_TIMESTAMP,
                        lq_updated_by = $2
                    WHERE lq_id = $3
                    `,
                    [
                        pendingAfter,
                        prId,
                        quota.lq_id
                    ]
                );
            }

            if (currentStatus === "approved") {
                usedAfter = Math.max(
                    usedBefore - requestedDays,
                    0
                );

                await client.query(
                    `
                    UPDATE public.leave_quota
                    SET
                        lq_used_days = $1,
                        lq_updated_at = CURRENT_TIMESTAMP,
                        lq_updated_by = $2
                    WHERE lq_id = $3
                    `,
                    [
                        usedAfter,
                        prId,
                        quota.lq_id
                    ]
                );
            }

            const updateResult = await client.query(
                `
                UPDATE public.leave_requests
                SET
                    lr_status_id = $1,
                    lr_cancelled_at = CURRENT_TIMESTAMP,
                    lr_cancellation_reason = $2,
                    lr_updated_at = CURRENT_TIMESTAMP,
                    lr_updated_by = $3
                WHERE lr_leave_request_id = $4
                RETURNING *
                `,
                [
                    cancelledStatusId,
                    reason,
                    prId,
                    requestId
                ]
            );

            const employeeName = [
                leaveRequest.employee_first_name,
                leaveRequest.employee_last_name
            ]
                .filter(Boolean)
                .join(" ")
                .trim();

            const managerName = [
                leaveRequest.manager_first_name,
                leaveRequest.manager_last_name
            ]
                .filter(Boolean)
                .join(" ")
                .trim();

            const employeeEmail =
                leaveRequest.employee_official_email ||
                leaveRequest.employee_organization_email ||
                leaveRequest.employee_personal_email ||
                null;

            const managerEmail =
                leaveRequest.manager_official_email ||
                leaveRequest.manager_organization_email ||
                leaveRequest.manager_personal_email ||
                null;

            return {
                request: updateResult.rows[0],

                employee: {
                    name:
                        employeeName ||
                        leaveRequest.employee_emp_id ||
                        "Employee",

                    emp_id:
                        leaveRequest.employee_emp_id,

                    email:
                        employeeEmail
                },

                manager: {
                    name:
                        managerName ||
                        leaveRequest.manager_emp_id ||
                        "Manager",

                    emp_id:
                        leaveRequest.manager_emp_id,

                    email:
                        managerEmail
                },

                leave_type: {
                    name:
                        leaveRequest.lt_leave_type_name,

                    code:
                        leaveRequest.lt_leave_type_code
                },

                original_status:
                    leaveRequest.ls_leave_status_name,

                quota: {
                    pending_days_before:
                        pendingBefore,

                    pending_days_after:
                        pendingAfter,

                    used_days_before:
                        usedBefore,

                    used_days_after:
                        usedAfter,

                    released_days:
                        requestedDays
                }
            };
        });

        const formatDateTime = (value) => {
            if (!value) {
                return "-";
            }

            const date = new Date(value);

            if (Number.isNaN(date.getTime())) {
                return "-";
            }

            const day = String(
                date.getDate()
            ).padStart(2, "0");

            const month = String(
                date.getMonth() + 1
            ).padStart(2, "0");

            const year =
                date.getFullYear();

            const hours = String(
                date.getHours()
            ).padStart(2, "0");

            const minutes = String(
                date.getMinutes()
            ).padStart(2, "0");

            return `${day}-${month}-${year}:${hours}:${minutes}`;
        };

        const request = result.request;

        const emailData = {
            employee_name:
                result.employee.name,

            employee_id:
                result.employee.emp_id,

            leave_request_id:
                request.request_id ||
                request.lr_leave_request_id,

            leave_type:
                result.leave_type.name,

            leave_type_code:
                result.leave_type.code || "-",

            from_date:
                formatDateTime(
                    request.lr_from_date
                ),

            to_date:
                formatDateTime(
                    request.lr_to_date
                ),

            total_days:
                request.lr_total_days,

            original_status:
                result.original_status,

            reason:
                request.lr_reason ||
                "No reason provided",

            cancellation_reason:
                request.lr_cancellation_reason ||
                "No cancellation reason provided",

            status:
                "Cancelled",

            applied_at:
                formatDateTime(
                    request.lr_applied_at
                ),

            cancelled_at:
                formatDateTime(
                    request.lr_cancelled_at
                ),

            pending_days:
                result.quota.pending_days_after,

            used_days:
                result.quota.used_days_after,

            manager_name:
                result.manager.name,

            manager_id:
                result.manager.emp_id
        };

        console.log(
            "================ EMPLOYEE EMAIL ================"
        );

        console.log(
            "Employee:",
            result.employee.name
        );

        console.log(
            "Employee Email:",
            result.employee.email
        );

        console.log(
            "================================================="
        );

        if (result.employee.email) {
            try {
                await sendEmail(
                    result.employee.email,
                    `Leave Request Cancelled - ${
                        request.request_id ||
                        request.lr_leave_request_id
                    }`,
                    "leave_cancelled",
                    emailData
                );

                console.log(
                    `[LEAVE CANCELLATION EMPLOYEE EMAIL SENT] Request=${
                        request.request_id ||
                        request.lr_leave_request_id
                    } To=${result.employee.email}`
                );
            } catch (emailError) {
                console.error(
                    `[LEAVE CANCELLATION EMPLOYEE EMAIL ERROR] Request=${
                        request.request_id ||
                        request.lr_leave_request_id
                    } To=${result.employee.email}`,
                    emailError
                );
            }
        } else {
            console.log(
                "[LEAVE CANCELLATION] Employee email not found."
            );
        }

        console.log(
            "================ MANAGER EMAIL ================"
        );

        console.log(
            "Manager:",
            result.manager.name
        );

        console.log(
            "Manager Email:",
            result.manager.email
        );

        console.log(
            "================================================="
        );

        if (result.manager.email) {
            try {
                await sendEmail(
                    result.manager.email,
                    `Leave Request Cancelled - ${
                        request.request_id ||
                        request.lr_leave_request_id
                    }`,
                    "leave_cancelled_manager",
                    emailData
                );

                console.log(
                    `[LEAVE CANCELLATION MANAGER EMAIL SENT] Request=${
                        request.request_id ||
                        request.lr_leave_request_id
                    } To=${result.manager.email}`
                );
            } catch (emailError) {
                console.error(
                    `[LEAVE CANCELLATION MANAGER EMAIL ERROR] Request=${
                        request.request_id ||
                        request.lr_leave_request_id
                    } To=${result.manager.email}`,
                    emailError
                );
            }
        } else {
            console.log(
                "[LEAVE CANCELLATION] Manager email not found."
            );
        }

        return successResponse(
            res,
            200,
            result,
            "Leave cancelled successfully."
        );

    } catch (error) {
        return handleDbError(res, error);
    }
};

exports.getPendingApprovals = async (req, res) => {
  try {
    const approverPrId = getLoggedInPrId(req);
    const { page, limit, offset } = getPaginationParams(req);

    const total = await LeaveRequests.count({
      where: { lr_reporting_to: approverPrId },
      include: [
        { model: LeaveStatus, as: "status", required: true, where: literal(`LOWER("status"."ls_leave_status_name") = 'pending'`) },
      ],
    });

    const rows = await LeaveRequests.findAll({
      where: { lr_reporting_to: approverPrId },
      include: [
        { model: LeaveStatus, as: "status", required: true, where: literal(`LOWER("status"."ls_leave_status_name") = 'pending'`) },
        { model: LeaveTypes, as: "leaveType" },
      ],
      order: [["lr_applied_at", "ASC"]],
      limit,
      offset,
    });

    const employeeIds = [...new Set(rows.map((r) => r.lr_pr_id))];
    const employees = await Organizations.findAll({ where: { pr_id: employeeIds } });
    const employeeMap = new Map(employees.map((e) => [e.pr_id, e]));

    const mapped = rows.map((r) => {
      const j = r.toJSON();
      const emp = employeeMap.get(j.lr_pr_id);
      return {
        lr_leave_request_id: j.lr_leave_request_id,
        lr_pr_id: j.lr_pr_id,
        employee_id: emp?.or_emp_id ?? null,
        employee_name: emp?.or_organization_name ?? null,
        department_id: emp?.or_department_id ?? null,
        designation_id: emp?.or_designation_id ?? null,
        lr_leave_type_id: j.lr_leave_type_id,
        lt_leave_type_code: r.leaveType?.lt_leave_type_code,
        lt_leave_type_name: r.leaveType?.lt_leave_type_name,
        lt_is_paid: r.leaveType?.lt_is_paid,
        lr_from_date: j.lr_from_date ? String(j.lr_from_date).slice(0, 10) : null,
        lr_to_date: j.lr_to_date ? String(j.lr_to_date).slice(0, 10) : null,
        lr_total_days: j.lr_total_days,
        lr_is_half_day: j.lr_is_half_day, lr_half_day: j.lr_half_day,
        lr_from_time: j.lr_from_time, lr_to_time: j.lr_to_time,
        lr_reason: j.lr_reason,
        lr_applied_at: j.lr_applied_at,
        ls_leave_status_id: r.status?.ls_leave_status_id,
        ls_leave_status_name: r.status?.ls_leave_status_name,
      };
    });

return res.status(200).json({ success: true, message: mapped, data: total, pagination: limit });
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message, error.code);
    return handleDbError(res, error);
  }
};

exports.approveLeave = async (req, res) => {
  try {
    const approverPrId = getLoggedInPrId(req);
    const requestId = Number(req.params.id);
    const remark = req.body?.remark || null;

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }
    if (!approverPrId) {
      return errorResponse(res, "Unable to identify logged-in approver.", 401);
    }

    const result = await withTransaction(async (client) => {
      const approvedStatusId = await getLeaveStatusId(client, "Approved");

      const requestResult = await client.query(
        `SELECT lr.*, ls.ls_leave_status_name, employee.or_id AS employee_or_id, employee.pr_id AS employee_pr_id, employee.or_emp_id AS employee_emp_id, employee.or_official_email AS employee_official_email, employee.or_reporting_to_id, cm.cpt_name AS employee_organization_name, employee_personal.pr_first_name AS employee_first_name, employee_personal.pr_last_name AS employee_last_name, employee_personal.pr_email AS employee_personal_email, manager.pr_id AS manager_pr_id, manager.or_emp_id AS manager_emp_id, manager.or_official_email AS manager_official_email, manager_personal.pr_first_name AS manager_first_name, manager_personal.pr_last_name AS manager_last_name, manager_personal.pr_email AS manager_personal_email, lt.lt_leave_type_name, lt.lt_leave_type_code
        FROM public.leave_requests lr
        INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
        INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id
        INNER JOIN public.personal employee_personal ON employee_personal.pr_id = employee.pr_id
        INNER JOIN public.organizations manager ON manager.or_id = employee.or_reporting_to_id
        LEFT JOIN public.personal manager_personal ON manager_personal.pr_id = manager.pr_id
        INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
        LEFT JOIN public.companies_master cm ON cm.cpt_id = employee.or_company_id
        WHERE lr.lr_leave_request_id = $1
        FOR UPDATE OF lr`,
        [requestId]
      );

      if (requestResult.rows.length === 0) {
        const error = new Error("Leave request not found.");
        error.statusCode = 404;
        throw error;
      }

      const leaveRequest = requestResult.rows[0];

      if (Number(leaveRequest.manager_pr_id) !== Number(approverPrId)) {
        const error = new Error("You are not authorized to approve this leave request.");
        error.statusCode = 403;
        throw error;
      }

      const currentStatus = String(leaveRequest.ls_leave_status_name || "").toLowerCase();

      if (currentStatus !== "pending") {
        const error = new Error(`Leave cannot be approved because current status is ${leaveRequest.ls_leave_status_name}.`);
        error.statusCode = 400;
        throw error;
      }

      const quotaResult = await client.query(
        `SELECT lq_id, lq_pr_id, lq_leave_type_id, lq_leave_year, lq_allocated_days, lq_carry_forward_days, lq_used_days, lq_pending_days FROM public.leave_quota WHERE lq_pr_id = $1 AND lq_leave_type_id = $2 AND lq_leave_year = EXTRACT(YEAR FROM $3::date) FOR UPDATE`,
        [leaveRequest.lr_pr_id, leaveRequest.lr_leave_type_id, leaveRequest.lr_from_date]
      );

      if (quotaResult.rows.length === 0) {
        const error = new Error("Leave quota not found.");
        error.statusCode = 400;
        throw error;
      }

      const quota = quotaResult.rows[0];
      const pendingDays = Number(quota.lq_pending_days || 0);
      const requestedDays = Number(leaveRequest.lr_total_days || 0);

      if (requestedDays <= 0) {
        const error = new Error("Invalid leave request days.");
        error.statusCode = 400;
        throw error;
      }

      if (pendingDays < requestedDays) {
        const error = new Error("Invalid quota state. Pending leave balance is insufficient.");
        error.statusCode = 409;
        throw error;
      }

      const usedDaysBefore = Number(quota.lq_used_days || 0);
      const pendingDaysAfter = pendingDays - requestedDays;
      const usedDaysAfter = usedDaysBefore + requestedDays;

      await client.query(
        `UPDATE public.leave_quota SET lq_pending_days = $1, lq_used_days = $2, lq_updated_at = CURRENT_TIMESTAMP, lq_updated_by = $3 WHERE lq_id = $4`,
        [pendingDaysAfter, usedDaysAfter, approverPrId, quota.lq_id]
      );

      const requestNumber = Number(leaveRequest.lr_leave_request_id);
      const requestDate = leaveRequest.lr_applied_at ? new Date(leaveRequest.lr_applied_at) : new Date();
      const day = String(requestDate.getDate()).padStart(2, "0");
      const month = String(requestDate.getMonth() + 1).padStart(2, "0");
      const year = requestDate.getFullYear();
      const generatedRequestId = `${day}${month}${year}${String(requestNumber).padStart(2, "0")}`;

      const updateResult = await client.query(
        `UPDATE public.leave_requests SET request_id = COALESCE(request_id, $1), lr_status_id = $2, lr_approver_by = $3, lr_approver_at = CURRENT_TIMESTAMP, lr_approver_remark = $4, lr_ismailfromapprover = FALSE, lr_updated_at = CURRENT_TIMESTAMP, lr_updated_by = $3 WHERE lr_leave_request_id = $5 RETURNING *`,
        [generatedRequestId, approvedStatusId, approverPrId, remark, requestId]
      );

      const employeeName = [leaveRequest.employee_first_name, leaveRequest.employee_last_name].filter(Boolean).join(" ").trim();
      const managerName = [leaveRequest.manager_first_name, leaveRequest.manager_last_name].filter(Boolean).join(" ").trim();
      const employeeOfficialEmail = leaveRequest.employee_official_email || null;
      const managerOfficialEmail = leaveRequest.manager_official_email || null;

      return {
        request: updateResult.rows[0],
        employee: {
          pr_id: leaveRequest.employee_pr_id,
          emp_id: leaveRequest.employee_emp_id,
          name: employeeName || leaveRequest.employee_emp_id || "Employee",
          official_email: employeeOfficialEmail,
          email: employeeOfficialEmail,
          personal_email: leaveRequest.employee_personal_email || null,
          organization: leaveRequest.employee_organization_name || "-",
        },
        manager: {
          pr_id: leaveRequest.manager_pr_id,
          emp_id: leaveRequest.manager_emp_id,
          name: managerName || leaveRequest.manager_emp_id || "Manager",
          official_email: managerOfficialEmail,
          email: managerOfficialEmail,
          personal_email: leaveRequest.manager_personal_email || null,
        },
        leave_type: { name: leaveRequest.lt_leave_type_name, code: leaveRequest.lt_leave_type_code },
        quota: {
          lq_id: quota.lq_id,
          allocated_days: Number(quota.lq_allocated_days || 0),
          carry_forward_days: Number(quota.lq_carry_forward_days || 0),
          pending_days_before: pendingDays,
          pending_days_after: pendingDaysAfter,
          used_days_before: usedDaysBefore,
          used_days_after: usedDaysAfter,
        },
      };
    });

    const formatDateTimeLocal = (value) => {
      if (!value) return "-";
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return "-";
      const day = String(date.getDate()).padStart(2, "0");
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const year = date.getFullYear();
      let hours = date.getHours();
      const minutes = String(date.getMinutes()).padStart(2, "0");
      const amPm = hours >= 12 ? "PM" : "AM";
      hours = hours % 12 || 12;
      hours = String(hours).padStart(2, "0");
      return `${day}-${month}-${year} ${hours}:${minutes} ${amPm}`;
    };

    const request = result.request;
    const leaveRequestId = request.request_id || request.lr_leave_request_id;
    const formattedAppliedAt = formatDateTimeLocal(request.lr_applied_at);
    const formattedApprovedAt = formatDateTimeLocal(request.lr_approver_at);

    const emailData = {
      employee_name: result.employee.name,
      employee_id: result.employee.emp_id,
      employee_official_email: result.employee.official_email || "-",
      organization_name: result.employee.organization,
      manager_name: result.manager.name,
      manager_id: result.manager.emp_id,
      manager_official_email: result.manager.official_email || "-",
      leave_request_id: leaveRequestId,
      leave_type: result.leave_type.name,
      leave_type_code: result.leave_type.code || "-",
      from_date: formatDateTimeLocal(request.lr_from_date),
      to_date: formatDateTimeLocal(request.lr_to_date),
      total_days: request.lr_total_days,
      reason: request.lr_reason || "No reason provided",
      status: "Approved",
      applied_at: formattedAppliedAt,
      approved_at: formattedApprovedAt,
      approver_remark: request.lr_approver_remark || "No remark provided",
      allocated_days: result.quota.allocated_days,
      carry_forward_days: result.quota.carry_forward_days,
      pending_days_before: result.quota.pending_days_before,
      pending_days: result.quota.pending_days_after,
      used_days_before: result.quota.used_days_before,
      used_days: result.quota.used_days_after,
    };

    let employeeEmailSent = false;
    let managerEmailSent = false;

    try {
      const employeeEmail = result.employee.official_email;

      if (employeeEmail && String(employeeEmail).trim()) {
        await sendEmail(employeeEmail.trim(), `Leave Request Approved - ${leaveRequestId}`, "leave_approved", emailData);
        employeeEmailSent = true;
        console.log(`[LEAVE APPROVAL EMAIL SENT] Request=${leaveRequestId} Employee=${result.employee.name} To=${employeeEmail}`);
      } else {
        console.warn(`[LEAVE APPROVAL EMAIL SKIPPED] Employee official email not found. Request=${leaveRequestId} EmployeePR=${result.employee.pr_id} EmpId=${result.employee.emp_id}`);
      }

      const managerEmail = result.manager.official_email;

      if (managerEmail && String(managerEmail).trim()) {
        await sendEmail(managerEmail.trim(), `Leave Request Approved - ${leaveRequestId}`, "leave_approved_manager", emailData);
        managerEmailSent = true;
        console.log(`[LEAVE APPROVAL MANAGER EMAIL SENT] Request=${leaveRequestId} Manager=${result.manager.name} To=${managerEmail}`);
      } else {
        console.warn(`[LEAVE APPROVAL MANAGER EMAIL SKIPPED] Manager official email not found. Request=${leaveRequestId} ManagerPR=${result.manager.pr_id} ManagerEmpId=${result.manager.emp_id}`);
      }

      if (employeeEmailSent || managerEmailSent) {
        await db.query(
          `UPDATE public.leave_requests SET lr_ismailfromapprover = TRUE, lr_updated_at = CURRENT_TIMESTAMP, lr_updated_by = $1 WHERE lr_leave_request_id = $2`,
          [approverPrId, request.lr_leave_request_id]
        );
      }
    } catch (emailError) {
      console.error(`[LEAVE APPROVAL EMAIL ERROR] Request=${leaveRequestId}`, emailError);
    }

    return successResponse(
      res,
      200,
      {
        ...result,
        email: {
          employee_email: result.employee.official_email,
          manager_email: result.manager.official_email,
          employee_email_sent: employeeEmailSent,
          manager_email_sent: managerEmailSent,
          both_sent: employeeEmailSent && managerEmailSent,
        },
      },
      "Leave approved successfully."
    );
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.editLeave = async (req, res) => {
  try {
    const prId = Number(getLoggedInPrId(req));
    const requestId = Number(req.params.id);
    const { leave_type_id, from_date, to_date, reason } = req.body;

let half;
try {
  half = parseHalfDayInput(req.body, from_date, to_date);
} catch (e) {
  return errorResponse(res, e.message, e.statusCode || 400);
}

    if (!Number.isInteger(prId) || prId <= 0) {
      return errorResponse(res, "Valid employee ID is required.", 400);
    }
    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }

    const leaveTypeId = Number(leave_type_id);

    if (!Number.isInteger(leaveTypeId) || leaveTypeId <= 0) {
      return errorResponse(res, "Valid leave_type_id is required.", 400);
    }
    if (!isValidDate(from_date)) {
      return errorResponse(res, "Valid from_date is required in YYYY-MM-DD format.", 400);
    }
    if (!isValidDate(to_date)) {
      return errorResponse(res, "Valid to_date is required in YYYY-MM-DD format.", 400);
    }
    if (from_date > to_date) {
      return errorResponse(res, "From date cannot be greater than to date.", 400);
    }

    const fromYear = Number(String(from_date).substring(0, 4));
    const toYear = Number(String(to_date).substring(0, 4));

    if (!Number.isInteger(fromYear) || !Number.isInteger(toYear)) {
      return errorResponse(res, "Invalid leave year.", 400);
    }
    if (fromYear !== toYear) {
      return errorResponse(res, "Leave dates must belong to the same year.", 400);
    }

    const newYear = fromYear;

    const result = await withApprovalTransaction(async (client, transaction) => {
      const pendingStatusId = await getLeaveStatusId(client, "Pending");

      if (!Number.isInteger(Number(pendingStatusId)) || Number(pendingStatusId) <= 0) {
        const error = new Error("Pending leave status ID is invalid.");
        error.statusCode = 500;
        throw error;
      }

      const requestResult = await client.query(
        `SELECT lr.*, ls.ls_leave_status_name, lt.lt_leave_type_name, lt.lt_leave_type_code, lt.lt_is_paid, lt.lt_emptype, employee.pr_id AS employee_pr_id, employee.or_emp_id AS employee_emp_id, employee.or_official_email AS employee_official_email, employee.or_reporting_to_id, employee_personal.pr_first_name AS employee_first_name, employee_personal.pr_last_name AS employee_last_name, employee_personal.pr_email AS employee_personal_email, manager.pr_id AS manager_pr_id, manager.or_emp_id AS manager_emp_id, manager.or_official_email AS manager_official_email, manager_personal.pr_first_name AS manager_first_name, manager_personal.pr_last_name AS manager_last_name, manager_personal.pr_email AS manager_personal_email
        FROM public.leave_requests lr
        INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
        INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
        INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id
        INNER JOIN public.personal employee_personal ON employee_personal.pr_id = employee.pr_id
        LEFT JOIN public.organizations manager ON manager.or_id = employee.or_reporting_to_id AND manager.or_is_active = TRUE
        LEFT JOIN public.personal manager_personal ON manager_personal.pr_id = manager.pr_id
        WHERE lr.lr_leave_request_id = $1
        FOR UPDATE OF lr`,
        [requestId]
      );

      if (requestResult.rows.length === 0) {
        const error = new Error("Leave request not found.");
        error.statusCode = 404;
        throw error;
      }

      const oldRequest = requestResult.rows[0];

      if (Number(oldRequest.lr_pr_id) !== Number(prId)) {
        const error = new Error("You are not authorized to edit this leave request.");
        error.statusCode = 403;
        throw error;
      }

      const currentStatus = String(oldRequest.ls_leave_status_name || "").trim().toLowerCase();
      const editableStatuses = ["pending", "approved", "rejected", "cancelled"];

      if (!editableStatuses.includes(currentStatus)) {
        const error = new Error(`Leave cannot be edited because current status is ${oldRequest.ls_leave_status_name}.`);
        error.statusCode = 400;
        throw error;
      }

      if (!oldRequest.lr_from_date) {
        const error = new Error("Existing leave request has no valid from date.");
        error.statusCode = 400;
        throw error;
      }

      const oldFromDate = String(oldRequest.lr_from_date).substring(0, 10);
      const oldYear = Number(oldFromDate.substring(0, 4));

      if (!Number.isInteger(oldYear) || oldYear <= 0) {
        const error = new Error("Existing leave request has an invalid leave year.");
        error.statusCode = 400;
        throw error;
      }

      const oldLeaveTypeId = Number(oldRequest.lr_leave_type_id);

      if (!Number.isInteger(oldLeaveTypeId) || oldLeaveTypeId <= 0) {
        const error = new Error("Existing leave request has an invalid leave type.");
        error.statusCode = 400;
        throw error;
      }

      const oldDays = Number(oldRequest.lr_total_days || 0);

      if (!Number.isFinite(oldDays) || oldDays < 0) {
        const error = new Error("Existing leave request has an invalid total days value.");
        error.statusCode = 400;
        throw error;
      }

      const employeeResult = await client.query(
        `SELECT o.pr_id, o.or_emp_id, o.or_official_email, o.or_reporting_to_id, CONCAT_WS(' ', p.pr_first_name, p.pr_last_name) AS employee_name, p.pr_email AS employee_email FROM public.organizations o INNER JOIN public.personal p ON p.pr_id = o.pr_id WHERE o.pr_id = $1 AND o.or_is_active = TRUE LIMIT 1`,
        [prId]
      );

      if (employeeResult.rows.length === 0) {
        const error = new Error("Employee organization information not found.");
        error.statusCode = 400;
        throw error;
      }

      const employee = employeeResult.rows[0];
      const employeeOfficialEmail = employee.or_official_email || null;

      if (!employeeOfficialEmail) {
        const error = new Error("Employee official email is not configured.");
        error.statusCode = 400;
        throw error;
      }

      const reportingToId = Number(employee.or_reporting_to_id);

      if (!Number.isInteger(reportingToId) || reportingToId <= 0) {
        const error = new Error("Reporting manager is not assigned to this employee.");
        error.statusCode = 400;
        throw error;
      }

      const managerResult = await client.query(
        `SELECT o.pr_id, o.or_emp_id, o.or_official_email, CONCAT_WS(' ', p.pr_first_name, p.pr_last_name) AS manager_name, p.pr_email AS manager_email FROM public.organizations o INNER JOIN public.personal p ON p.pr_id = o.pr_id WHERE o.or_id = $1 AND o.or_is_active = TRUE LIMIT 1`,
        [reportingToId]
      );

      if (managerResult.rows.length === 0) {
        const error = new Error("Reporting manager information not found.");
        error.statusCode = 400;
        throw error;
      }

      const manager = managerResult.rows[0];
      const managerOfficialEmail = manager.or_official_email || null;

      if (!managerOfficialEmail) {
        const error = new Error("Reporting manager official email is not configured.");
        error.statusCode = 400;
        throw error;
      }

      const newLeaveType = await getApplicableLeaveType(client, prId, leaveTypeId, from_date, to_date);

      if (!newLeaveType) {
        const error = new Error("Invalid or inactive leave type.");
        error.statusCode = 400;
        throw error;
      }

      const newLeaveTypeCode = String(newLeaveType.lt_leave_type_code || "").trim().toUpperCase();
      const requestedDays = Number(calculateTotalDays(from_date, to_date, newLeaveTypeCode, half.isHalfDay));

      if (!Number.isFinite(requestedDays) || requestedDays <= 0) {
        const error = new Error(
          newLeaveTypeCode === "PL" ? "Invalid leave duration. PL leave does not count Sundays." : "Invalid leave duration."
        );
        error.statusCode = 400;
        throw error;
      }

      const newLeaveTypeId = Number(leaveTypeId);

      if (!Number.isInteger(newLeaveTypeId) || newLeaveTypeId <= 0) {
        const error = new Error("Invalid new leave type ID.");
        error.statusCode = 400;
        throw error;
      }

      const oldConsumesQuota = currentStatus === "pending" || currentStatus === "approved";
      const sameLeaveType = oldLeaveTypeId === newLeaveTypeId;
      const sameLeaveYear = oldYear === newYear;

     const overlapResult = await client.query(
  `SELECT lr.lr_leave_request_id, TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
          lr.lr_to_date, lr.lr_total_days, ls.ls_leave_status_name
   FROM public.leave_requests lr
   INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
   WHERE lr.lr_pr_id = $1
     AND lr.lr_leave_request_id <> $2
     AND lr.lr_leave_type_id = $3
     AND LOWER(ls.ls_leave_status_name) IN ('pending', 'approved')
     AND lr.lr_from_date <= $4::date
     AND lr.lr_to_date >= $5::date
     AND NOT (
           $6::boolean = TRUE
           AND lr.lr_is_half_day = TRUE
           AND lr.lr_half_day <> $7
         )
   LIMIT 1`,
  [prId, requestId, newLeaveTypeId, to_date, from_date, half.isHalfDay, half.halfDay]
);


      if (overlapResult.rows.length > 0) {
        const error = new Error(`Leave dates overlap with another ${newLeaveType.lt_leave_type_name} request.`);
        error.statusCode = 409;
        throw error;
      }

      const oldQuotaResult = await client.query(
        `SELECT * FROM public.leave_quota WHERE lq_pr_id = $1 AND lq_leave_type_id = $2 AND lq_leave_year = $3 FOR UPDATE`,
        [prId, oldLeaveTypeId, oldYear]
      );

      const oldQuota = oldQuotaResult.rows.length > 0 ? oldQuotaResult.rows[0] : null;

      if (oldQuota && (!Number.isInteger(Number(oldQuota.lq_id)) || Number(oldQuota.lq_id) <= 0)) {
        const error = new Error("Existing leave quota ID is invalid.");
        error.statusCode = 400;
        throw error;
      }

      const newQuotaResult = await client.query(
        `SELECT * FROM public.leave_quota WHERE lq_pr_id = $1 AND lq_leave_type_id = $2 AND lq_leave_year = $3 FOR UPDATE`,
        [prId, newLeaveTypeId, newYear]
      );

      const newQuota = newQuotaResult.rows.length > 0 ? newQuotaResult.rows[0] : null;

      if (newQuota && (!Number.isInteger(Number(newQuota.lq_id)) || Number(newQuota.lq_id) <= 0)) {
        const error = new Error("New leave quota ID is invalid.");
        error.statusCode = 400;
        throw error;
      }

      if (newLeaveTypeCode === "PL") {
        if (!newQuota) {
          const error = new Error("PL leave quota not found.");
          error.statusCode = 400;
          throw error;
        }

        const currentDate = new Date();
        const currentYear = currentDate.getFullYear();
        const currentMonth = currentDate.getMonth() + 1;
        let earnedPLDays = 12;

        if (newYear === currentYear) earnedPLDays = Math.min(currentMonth, 12);
        if (newYear < currentYear) earnedPLDays = 12;
        if (newYear > currentYear) earnedPLDays = 0;

        let usedPLDays = Number(newQuota.lq_used_days || 0);
        let pendingPLDays = Number(newQuota.lq_pending_days || 0);

        if (!Number.isFinite(usedPLDays)) usedPLDays = 0;
        if (!Number.isFinite(pendingPLDays)) pendingPLDays = 0;

        if (oldConsumesQuota && sameLeaveType && sameLeaveYear) {
          if (currentStatus === "approved") usedPLDays = Math.max(0, usedPLDays - oldDays);
          if (currentStatus === "pending") pendingPLDays = Math.max(0, pendingPLDays - oldDays);
        }

        const remainingEarnedPLDays = Math.max(0, earnedPLDays - usedPLDays - pendingPLDays);

        if (requestedDays > remainingEarnedPLDays) {
          const error = new Error(`PL leave limit exceeded. Available: ${remainingEarnedPLDays} day(s)`);
          error.statusCode = 400;
          throw error;
        }
      }

      if (newLeaveType.lt_is_paid === true) {
        if (!newQuota) {
          const error = new Error("Leave quota not found for the selected leave type.");
          error.statusCode = 400;
          throw error;
        }

        let usedDays = Number(newQuota.lq_used_days || 0);
        let pendingDays = Number(newQuota.lq_pending_days || 0);
        let allocatedDays = Number(newQuota.lq_allocated_days || 0);
        let carryForwardDays = Number(newQuota.lq_carry_forward_days || 0);

        if (!Number.isFinite(usedDays)) usedDays = 0;
        if (!Number.isFinite(pendingDays)) pendingDays = 0;
        if (!Number.isFinite(allocatedDays)) allocatedDays = 0;
        if (!Number.isFinite(carryForwardDays)) carryForwardDays = 0;

        if (oldConsumesQuota && sameLeaveType && sameLeaveYear) {
          if (currentStatus === "approved") usedDays = Math.max(0, usedDays - oldDays);
          if (currentStatus === "pending") pendingDays = Math.max(0, pendingDays - oldDays);
        }

        const availableDays = allocatedDays + carryForwardDays - usedDays - pendingDays;

        if (availableDays < requestedDays) {
          const error = new Error(`Insufficient leave balance. Available: ${availableDays}, Requested: ${requestedDays}. Use Unpaid Quota.`);
          error.statusCode = 400;
          throw error;
        }
      }

      if (oldConsumesQuota && oldQuota) {
        const oldQuotaId = Number(oldQuota.lq_id);

        if (!Number.isInteger(oldQuotaId) || oldQuotaId <= 0) {
          const error = new Error("Invalid old quota ID.");
          error.statusCode = 400;
          throw error;
        }

        if (currentStatus === "pending") {
          await client.query(
            `UPDATE public.leave_quota SET lq_pending_days = GREATEST(COALESCE(lq_pending_days, 0) - $1, 0), lq_updated_at = CURRENT_TIMESTAMP, lq_updated_by = $2 WHERE lq_id = $3`,
            [oldDays, prId, oldQuotaId]
          );
        }

        if (currentStatus === "approved") {
          await client.query(
            `UPDATE public.leave_quota SET lq_used_days = GREATEST(COALESCE(lq_used_days, 0) - $1, 0), lq_updated_at = CURRENT_TIMESTAMP, lq_updated_by = $2 WHERE lq_id = $3`,
            [oldDays, prId, oldQuotaId]
          );
        }
      }

      if (!newQuota) {
        const error = new Error("Leave quota not found for the selected leave type.");
        error.statusCode = 400;
        throw error;
      }

      const newQuotaId = Number(newQuota.lq_id);

      if (!Number.isInteger(newQuotaId) || newQuotaId <= 0) {
        const error = new Error("Invalid new quota ID.");
        error.statusCode = 400;
        throw error;
      }

      await client.query(
        `UPDATE public.leave_quota SET lq_pending_days = COALESCE(lq_pending_days, 0) + $1, lq_updated_at = CURRENT_TIMESTAMP, lq_updated_by = $2 WHERE lq_id = $3`,
        [requestedDays, prId, newQuotaId]
      );

      const updateResult = await client.query(
  `UPDATE public.leave_requests SET
     lr_leave_type_id = $1, lr_from_date = $2, lr_to_date = $3, lr_total_days = $4,
     lr_reason = $5, lr_status_id = $6, lr_reporting_to = $7,
     lr_is_half_day = $8, lr_half_day = $9, lr_from_time = $10, lr_to_time = $11,
     lr_approver_by = NULL, lr_approver_at = NULL, lr_approver_remark = NULL,
     lr_ismailfromapprover = FALSE, lr_ismailfromrequester = FALSE,
     lr_updated_at = CURRENT_TIMESTAMP, lr_updated_by = $12
   WHERE lr_leave_request_id = $13 RETURNING *`,
  [newLeaveTypeId, from_date, to_date, requestedDays, reason || null, Number(pendingStatusId),
   manager.pr_id, half.isHalfDay, half.halfDay, half.fromTime, half.toTime, prId, requestId]
);

      if (updateResult.rows.length === 0) {
        const error = new Error("Leave request could not be updated.");
        error.statusCode = 400;
        throw error;
      }

      const currentInstance = await approvalService.getCurrentInstance(
        "LEAVE",
        requestId,
        { transaction }
      );
      const approval = currentInstance
        ? await approvalService.resubmitForApproval({
            requestTypeCode: "LEAVE",
            requestId,
            employeePrId: prId,
            transaction,
          })
        : await approvalService.submitForApproval({
            requestTypeCode: "LEAVE",
            requestId,
            employeePrId: prId,
            transaction,
          });

      return {
        request: updateResult.rows[0],
        approval,
        employee: {
          pr_id: employee.pr_id,
          name: employee.employee_name || employee.or_emp_id || "Employee",
          emp_id: employee.or_emp_id,
          official_email: employee.or_official_email || null,
        },
        manager: {
          pr_id: manager.pr_id,
          emp_id: manager.or_emp_id,
          name: manager.manager_name || manager.or_emp_id || "Manager",
          official_email: manager.or_official_email || null,
        },
        leave_type: { name: newLeaveType.lt_leave_type_name, code: newLeaveType.lt_leave_type_code || "-" },
        previous_status: oldRequest.ls_leave_status_name,
        new_status: "Pending",
        previous_leave_type_id: oldLeaveTypeId,
        new_leave_type_id: newLeaveTypeId,
        previous_days: oldDays,
        new_days: requestedDays,
        quota_status: "Quota updated successfully",
      };
    });

    try {
      const request = result.request;

      const formatDate = (value) => {
        if (!value) return "-";
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "-";
        const day = String(date.getDate()).padStart(2, "0");
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const year = date.getFullYear();
        return `${day}-${month}-${year}`;
      };

      const formatDateTimeEdit = (value) => {
        if (!value) return "-";
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "-";
        const day = String(date.getDate()).padStart(2, "0");
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const year = date.getFullYear();
        let hours = date.getHours();
        const minutes = String(date.getMinutes()).padStart(2, "0");
        const ampm = hours >= 12 ? "PM" : "AM";
        hours = hours % 12 || 12;
        return `${day}-${month}-${year} ${String(hours).padStart(2, "0")}:${minutes} ${ampm}`;
      };

      const employeeEmail = result.employee?.official_email || null;
      const managerEmail = result.manager?.official_email || null;
      const requestNumber = request.lr_leave_request_id;

      const emailData = {
        manager_name: result.manager.name,
        employee_name: result.employee.name,
        employee_id: result.employee.emp_id || "-",
        employee_email: employeeEmail || "-",
        manager_email: managerEmail || "-",
        leave_request_id: requestNumber,
        request_id: request.request_id,
        leave_type: result.leave_type.name,
        leave_type_code: result.leave_type.code,
        from_date: formatDate(request.lr_from_date),
        to_date: formatDate(request.lr_to_date),
        total_days: request.lr_total_days,
        reason: request.lr_reason || "No reason provided",
        previous_status: result.previous_status || "-",
        status: "Pending",
        applied_at: formatDateTimeEdit(request.lr_applied_at),
        updated_at: formatDateTimeEdit(request.lr_updated_at),
      };

      const emailPromises = [];

      if (managerEmail) {
        emailPromises.push(
          sendEmail(managerEmail, `Leave Request Updated - ${request.request_id}`, "leave_request_edit_manager", emailData)
            .then(() => ({ type: "manager", email: managerEmail, success: true }))
            .catch((error) => ({ type: "manager", email: managerEmail, success: false, error }))
        );
      }

      if (employeeEmail) {
        emailPromises.push(
          sendEmail(employeeEmail, `Leave Request Updated - ${request.request_id}`, "leave_request_edit", emailData)
            .then(() => ({ type: "employee", email: employeeEmail, success: true }))
            .catch((error) => ({ type: "employee", email: employeeEmail, success: false, error }))
        );
      }

      const emailResults = await Promise.all(emailPromises);
      let managerMailSent = false;
      let employeeMailSent = false;

      for (const emailResult of emailResults) {
        if (emailResult.success) {
          if (emailResult.type === "manager") managerMailSent = true;
          if (emailResult.type === "employee") employeeMailSent = true;
          console.log(`[LEAVE EDIT EMAIL SENT] Request=${requestNumber} Type=${emailResult.type} To=${emailResult.email}`);
        } else {
          console.error(`[LEAVE EDIT EMAIL ERROR] Request=${requestNumber} Type=${emailResult.type} To=${emailResult.email}`, emailResult.error);
        }
      }

      if (managerMailSent || employeeMailSent) {
        await db.query(
          `UPDATE public.leave_requests SET lr_ismailfromrequester = $1, lr_updated_at = CURRENT_TIMESTAMP, lr_updated_by = $2 WHERE lr_leave_request_id = $3`,
          [employeeMailSent, prId, requestNumber]
        );
      }
    } catch (emailError) {
      console.error(`[LEAVE EDIT EMAIL ERROR] Request=${result.request.lr_leave_request_id}`, emailError);
    }

    return successResponse(res, 200, result, "Leave request edited successfully and sent for approval again.");
  } catch (error) {
    console.error("[EDIT LEAVE ERROR]", error);
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message, error.code);
    return handleDbError(res, error);
  }
};

exports.rejectLeave = async (req, res) => {
  try {
    const approverPrId = getLoggedInPrId(req);
    const requestId = Number(req.params.id);
    const remark = req.body?.remark || null;

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }
    if (!approverPrId) {
      return errorResponse(res, "Unable to identify logged-in approver.", 401);
    }

    const result = await withTransaction(async (client) => {
      const rejectedStatusId = await getLeaveStatusId(client, "Rejected");

      const requestResult = await client.query(
        `SELECT lr.*, ls.ls_leave_status_name, employee.or_id AS employee_or_id, employee.pr_id AS employee_pr_id, employee.or_emp_id AS employee_emp_id, employee.or_official_email AS employee_official_email, employee.or_reporting_to_id, cm.cpt_name AS employee_organization_name, employee_personal.pr_first_name AS employee_first_name, employee_personal.pr_last_name AS employee_last_name, employee_personal.pr_email AS employee_personal_email, manager.pr_id AS manager_pr_id, manager.or_emp_id AS manager_emp_id, manager.or_official_email AS manager_official_email, manager_personal.pr_first_name AS manager_first_name, manager_personal.pr_last_name AS manager_last_name, manager_personal.pr_email AS manager_personal_email, lt.lt_leave_type_name, lt.lt_leave_type_code
        FROM public.leave_requests lr
        INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
        INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id
        INNER JOIN public.personal employee_personal ON employee_personal.pr_id = employee.pr_id
        INNER JOIN public.organizations manager ON manager.or_id = employee.or_reporting_to_id
        LEFT JOIN public.personal manager_personal ON manager_personal.pr_id = manager.pr_id
        INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
        LEFT JOIN public.companies_master cm ON cm.cpt_id = employee.or_company_id
        WHERE lr.lr_leave_request_id = $1
        FOR UPDATE OF lr`,
        [requestId]
      );

      if (requestResult.rows.length === 0) {
        const error = new Error("Leave request not found.");
        error.statusCode = 404;
        throw error;
      }

      const leaveRequest = requestResult.rows[0];

      if (Number(leaveRequest.manager_pr_id) !== Number(approverPrId)) {
        const error = new Error("You are not authorized to reject this leave request.");
        error.statusCode = 403;
        throw error;
      }

      const currentStatus = String(leaveRequest.ls_leave_status_name || "").toLowerCase();

      if (currentStatus !== "pending") {
        const error = new Error(`Leave cannot be rejected because current status is ${leaveRequest.ls_leave_status_name}.`);
        error.statusCode = 400;
        throw error;
      }

      const quotaResult = await client.query(
        `SELECT lq_id, lq_pr_id, lq_leave_type_id, lq_leave_year, lq_allocated_days, lq_carry_forward_days, lq_used_days, lq_pending_days FROM public.leave_quota WHERE lq_pr_id = $1 AND lq_leave_type_id = $2 AND lq_leave_year = EXTRACT(YEAR FROM $3::date) FOR UPDATE`,
        [leaveRequest.lr_pr_id, leaveRequest.lr_leave_type_id, leaveRequest.lr_from_date]
      );

      if (quotaResult.rows.length === 0) {
        const error = new Error("Leave quota not found.");
        error.statusCode = 400;
        throw error;
      }

      const quota = quotaResult.rows[0];
      const pendingDays = Number(quota.lq_pending_days || 0);
      const requestedDays = Number(leaveRequest.lr_total_days || 0);

      if (requestedDays <= 0) {
        const error = new Error("Invalid leave request days.");
        error.statusCode = 400;
        throw error;
      }

      if (pendingDays < requestedDays) {
        const error = new Error("Invalid quota state. Pending leave balance is insufficient.");
        error.statusCode = 409;
        throw error;
      }

      const pendingDaysAfter = pendingDays - requestedDays;
      const usedDays = Number(quota.lq_used_days || 0);

      await client.query(
        `UPDATE public.leave_quota SET lq_pending_days = $1, lq_updated_at = CURRENT_TIMESTAMP, lq_updated_by = $2 WHERE lq_id = $3`,
        [pendingDaysAfter, approverPrId, quota.lq_id]
      );

      const updateResult = await client.query(
        `UPDATE public.leave_requests SET lr_status_id = $1, lr_approver_by = $2, lr_approver_at = CURRENT_TIMESTAMP, lr_approver_remark = $3, lr_ismailfromapprover = FALSE, lr_updated_at = CURRENT_TIMESTAMP, lr_updated_by = $2 WHERE lr_leave_request_id = $4 RETURNING *`,
        [rejectedStatusId, approverPrId, remark, requestId]
      );

      const employeeName = [leaveRequest.employee_first_name, leaveRequest.employee_last_name].filter(Boolean).join(" ").trim();
      const managerName = [leaveRequest.manager_first_name, leaveRequest.manager_last_name].filter(Boolean).join(" ").trim();
      const employeeOfficialEmail = leaveRequest.employee_official_email || null;
      const managerOfficialEmail = leaveRequest.manager_official_email || null;

      return {
        request: updateResult.rows[0],
        employee: {
          pr_id: leaveRequest.employee_pr_id,
          emp_id: leaveRequest.employee_emp_id,
          name: employeeName || leaveRequest.employee_emp_id || "Employee",
          official_email: employeeOfficialEmail,
          email: employeeOfficialEmail,
          personal_email: leaveRequest.employee_personal_email || null,
          organization: leaveRequest.employee_organization_name || "-",
        },
        manager: {
          pr_id: leaveRequest.manager_pr_id,
          emp_id: leaveRequest.manager_emp_id,
          name: managerName || leaveRequest.manager_emp_id || "Manager",
          official_email: managerOfficialEmail,
          email: managerOfficialEmail,
          personal_email: leaveRequest.manager_personal_email || null,
        },
        leave_type: { name: leaveRequest.lt_leave_type_name, code: leaveRequest.lt_leave_type_code },
        quota: {
          lq_id: quota.lq_id,
          allocated_days: Number(quota.lq_allocated_days || 0),
          carry_forward_days: Number(quota.lq_carry_forward_days || 0),
          pending_days_before: pendingDays,
          pending_days_after: pendingDaysAfter,
          used_days: usedDays,
          released_days: requestedDays,
        },
      };
    });

    const formatDateTimeReject = (value) => {
      if (!value) return "-";
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return "-";
      const day = String(date.getDate()).padStart(2, "0");
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const year = date.getFullYear();
      let hours = date.getHours();
      const minutes = String(date.getMinutes()).padStart(2, "0");
      const amPm = hours >= 12 ? "PM" : "AM";
      hours = hours % 12 || 12;
      hours = String(hours).padStart(2, "0");
      return `${day}-${month}-${year} ${hours}:${minutes} ${amPm}`;
    };

    const request = result.request;
    const leaveRequestId = request.request_id || request.lr_leave_request_id;

    const emailData = {
      employee_name: result.employee.name,
      employee_id: result.employee.emp_id,
      employee_official_email: result.employee.official_email || "-",
      organization_name: result.employee.organization,
      manager_name: result.manager.name,
      manager_id: result.manager.emp_id,
      manager_official_email: result.manager.official_email || "-",
      leave_request_id: leaveRequestId,
      leave_type: result.leave_type.name,
      leave_type_code: result.leave_type.code || "-",
      from_date: formatDateTimeReject(request.lr_from_date),
      to_date: formatDateTimeReject(request.lr_to_date),
      total_days: request.lr_total_days,
      reason: request.lr_reason || "No reason provided",
      status: "Rejected",
      applied_at: formatDateTimeReject(request.lr_applied_at),
      rejected_at: formatDateTimeReject(request.lr_approver_at),
      approver_remark: request.lr_approver_remark || "No remark provided",
      pending_days_before: result.quota.pending_days_before,
      pending_days: result.quota.pending_days_after,
      used_days: result.quota.used_days,
      released_days: result.quota.released_days,
      allocated_days: result.quota.allocated_days,
      carry_forward_days: result.quota.carry_forward_days,
    };

    let employeeEmailSent = false;
    let managerEmailSent = false;

    try {
      const employeeEmail = result.employee.official_email;

      if (employeeEmail && String(employeeEmail).trim()) {
        await sendEmail(employeeEmail.trim(), `Leave Request Rejected - ${leaveRequestId}`, "leave_rejected", emailData);
        employeeEmailSent = true;
        console.log(`[LEAVE REJECTION EMAIL SENT] Request=${leaveRequestId} Employee=${result.employee.name} To=${employeeEmail}`);
      } else {
        console.warn(`[LEAVE REJECTION EMAIL SKIPPED] Employee official email not found. Request=${leaveRequestId} EmployeePR=${result.employee.pr_id} EmpId=${result.employee.emp_id}`);
      }

      const managerEmail = result.manager.official_email;

      if (managerEmail && String(managerEmail).trim()) {
        await sendEmail(managerEmail.trim(), `Leave Request Rejected - ${leaveRequestId}`, "leave_rejected_manager", emailData);
        managerEmailSent = true;
        console.log(`[LEAVE REJECTION MANAGER EMAIL SENT] Request=${leaveRequestId} Manager=${result.manager.name} To=${managerEmail}`);
      } else {
        console.warn(`[LEAVE REJECTION MANAGER EMAIL SKIPPED] Manager official email not found. Request=${leaveRequestId} ManagerPR=${result.manager.pr_id} ManagerEmpId=${result.manager.emp_id}`);
      }

      if (employeeEmailSent || managerEmailSent) {
        await db.query(
          `UPDATE public.leave_requests SET lr_ismailfromapprover = TRUE, lr_updated_at = CURRENT_TIMESTAMP, lr_updated_by = $1 WHERE lr_leave_request_id = $2`,
          [approverPrId, request.lr_leave_request_id]
        );
      }
    } catch (emailError) {
      console.error(`[LEAVE REJECTION EMAIL ERROR] Request=${leaveRequestId}`, emailError);
    }

    return successResponse(
      res,
      200,
      {
        ...result,
        email: {
          employee_email: result.employee.official_email,
          manager_email: result.manager.official_email,
          employee_email_sent: employeeEmailSent,
          manager_email_sent: managerEmailSent,
          both_sent: employeeEmailSent && managerEmailSent,
        },
      },
      "Leave rejected successfully."
    );
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getAllLeaveRequests = async (req, res) => {
  try {
    if (!hasAdminRole(req)) {
      return errorResponse(res, 403, "Administrator access is required.");
    }
    const { page, limit, offset } = getPaginationParams(req);
    const year = req.query.year ? validateYear(req.query.year) : null;
    const status = req.query.status || null;
    const employeePrId = req.query.pr_id ? Number(req.query.pr_id) : null;
    const values = [];
    let paramIndex = 1;
    let whereClause = `WHERE 1 = 1`;

    if (year) {
      whereClause += ` AND EXTRACT(YEAR FROM lr.lr_from_date) = $${paramIndex}`;
      values.push(year);
      paramIndex++;
    }
    if (status) {
      whereClause += ` AND LOWER(ls.ls_leave_status_name) = LOWER($${paramIndex})`;
      values.push(status);
      paramIndex++;
    }
    if (employeePrId && Number.isInteger(employeePrId)) {
      whereClause += ` AND lr.lr_pr_id = $${paramIndex}`;
      values.push(employeePrId);
      paramIndex++;
    }

    const countResult = await db.query(
      `SELECT COUNT(*) AS total FROM public.leave_requests lr INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id ${whereClause}`,
      values
    );
    const total = Number(countResult.rows[0].total || 0);

    const result = await db.query(
      `SELECT lr.lr_total_days, lr.lr_is_half_day, lr.lr_half_day, lr.lr_from_time, lr.lr_to_time, lr.lr_reason,lr.lr_leave_request_id, lr.lr_pr_id, employee.or_emp_id AS employee_id, employee.or_organization_name AS employee_name, employee.or_department_id AS department_id, employee.or_designation_id AS designation_id, lr.lr_leave_type_id, lt.lt_leave_type_code, lt.lt_leave_type_name, lt.lt_is_paid, TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date, TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date, lr.lr_total_days, lr.lr_reason, ls.ls_leave_status_id, ls.ls_leave_status_name, lr.lr_applied_at, lr.lr_approver_by, lr.lr_approver_at, lr.lr_approver_remark, lr.lr_cancelled_at, lr.lr_cancellation_reason, lr.lr_created_at, lr.lr_updated_at FROM public.leave_requests lr INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id ${whereClause} ORDER BY lr.lr_applied_at DESC LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...values, limit, offset]
    );

  return res.status(200).json({ success: true, message: result.rows, data: total, pagination: limit });
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getEmployeeLeaveBalance = async (req, res) => {
  try {
    const employeePrId = Number(req.params.prId);
    if (!Number.isInteger(employeePrId) || employeePrId <= 0) {
      return errorResponse(res, "Valid employee pr_id is required.", 400);
    }
    assertSelfOrAdmin(req, employeePrId);
    const year = validateYear(req.query.year) || new Date().getFullYear();

    const result = await withTransaction(async (client) => {
      const employee = await getEmployee(client, employeePrId);
      await ensureEmployeeQuota(client, employeePrId, year, getLoggedInPrId(req));

      const balanceResult = await client.query(
        `SELECT lq.lq_id, lq.lq_pr_id, lq.lq_leave_type_id, lq.lq_emptype, lq.lq_leave_year, lt.lt_leave_type_code, lt.lt_leave_type_name, lt.lt_is_paid, lq.lq_allocated_days, lq.lq_carry_forward_days, lq.lq_used_days, lq.lq_pending_days, (lq.lq_allocated_days + lq.lq_carry_forward_days - lq.lq_used_days - lq.lq_pending_days) AS available_days FROM public.leave_quota lq INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lq.lq_leave_type_id WHERE lq.lq_pr_id = $1 AND lq.lq_leave_year = $2 ORDER BY lt.lt_leave_type_name`,
        [employeePrId, year]
      );

      return {
        employee: { pr_id: employee.pr_id, employee_id: employee.employee_id, employee_type_id: employee.employee_type_id },
        year,
        balance: balanceResult.rows,
      };
    });

    return successResponse(res, 200, result, "Employee leave balance fetched successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getEmployeeLeaveRequests = async (req, res) => {
  try {
    const employeePrId = Number(req.params.prId);
    if (!Number.isInteger(employeePrId) || employeePrId <= 0) {
      return errorResponse(res, "Valid employee pr_id is required.", 400);
    }
    assertSelfOrAdmin(req, employeePrId);
    const { page, limit, offset } = getPaginationParams(req);
    const year = req.query.year ? validateYear(req.query.year) : null;

    const where = { lr_pr_id: employeePrId };
    if (year) {
      where[Op.and] = [literal(`EXTRACT(YEAR FROM "leave_requests"."lr_from_date") = ${Number(year)}`)];
    }

    const { rows, count } = await LeaveRequests.findAndCountAll({
      where,
      include: [
        { model: LeaveTypes, as: "leaveType", attributes: ["lt_leave_type_code", "lt_leave_type_name", "lt_is_paid"] },
        { model: LeaveStatus, as: "status", attributes: ["ls_leave_status_id", "ls_leave_status_name"] },
      ],
      order: [["lr_applied_at", "DESC"]],
      limit,
      offset,
      distinct: true,
    });

    const data = rows.map((r) => {
      const j = r.toJSON();
      const lt = j.leaveType || {};
      const ls = j.status || {};
      return {
        lr_leave_request_id: j.lr_leave_request_id,
        lr_pr_id: j.lr_pr_id,
        lt_leave_type_code: lt.lt_leave_type_code ?? null,
        lt_leave_type_name: lt.lt_leave_type_name ?? null,
        lt_is_paid: lt.lt_is_paid ?? null,
        lr_from_date: j.lr_from_date ? String(j.lr_from_date).slice(0, 10) : null,
        lr_to_date: j.lr_to_date ? String(j.lr_to_date).slice(0, 10) : null,
        lr_total_days: j.lr_total_days,
        lr_is_half_day: j.lr_is_half_day, lr_half_day: j.lr_half_day,
        lr_from_time: j.lr_from_time, lr_to_time: j.lr_to_time,
        lr_reason: j.lr_reason,
        ls_leave_status_id: ls.ls_leave_status_id ?? null,
        ls_leave_status_name: ls.ls_leave_status_name ?? null,
        lr_applied_at: j.lr_applied_at,
        lr_approver_by: j.lr_approver_by,
        lr_approver_at: j.lr_approver_at,
        lr_approver_remark: j.lr_approver_remark,
        lr_cancelled_at: j.lr_cancelled_at,
        lr_cancellation_reason: j.lr_cancellation_reason,
      };
    });

return res.status(200).json({ success: true, message: data, data: count, pagination: limit });
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getLeaveDashboard = async (req, res) => {
  try {
    const prId = getLoggedInPrId(req);
    const year = validateYear(req.query.year) || new Date().getFullYear();

    const result = await withTransaction(async (client) => {
      await ensureEmployeeQuota(client, prId, year, prId);

      const summaryResult = await client.query(
        `SELECT COUNT(*) AS total_leave_types, COALESCE(SUM(lq_allocated_days), 0) AS total_allocated_days, COALESCE(SUM(lq_carry_forward_days), 0) AS total_carry_forward_days, COALESCE(SUM(lq_used_days), 0) AS total_used_days, COALESCE(SUM(lq_pending_days), 0) AS total_pending_days, COALESCE(SUM(lq_allocated_days + lq_carry_forward_days - lq_used_days - lq_pending_days), 0) AS total_available_days FROM public.leave_quota WHERE lq_pr_id = $1 AND lq_leave_year = $2`,
        [prId, year]
      );

      const recentResult = await client.query(
        `SELECT lr.lr_leave_request_id, lt.lt_leave_type_name, TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date, TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date, lr.lr_total_days, ls.ls_leave_status_name, lr.lr_applied_at FROM public.leave_requests lr INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id WHERE lr.lr_pr_id = $1 ORDER BY lr.lr_applied_at DESC LIMIT 5`,
        [prId]
      );

      return { year, summary: summaryResult.rows[0], recent_requests: recentResult.rows };
    });

    return successResponse(res, 200, result, "Leave dashboard fetched successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getManagerLeaveRequests = async (req, res) => {
  try {
    const managerPrId = getLoggedInPrId(req);

    let page = parseInt(req.query.page, 10);
    let limit = parseInt(req.query.limit, 10);

    if (!Number.isInteger(page) || page < 1) page = 1;
    if (!Number.isInteger(limit) || limit < 1) limit = 10;
    if (limit > 1000) limit = 1000;

    const offset = (page - 1) * limit;
    const { employee_id, request_status, leave_type_code } = req.query;

  const roleResult = await db.query(
  `SELECT rm.rm_role_name FROM public.user_role_relation urr INNER JOIN public.usr_role_master rm ON rm.rm_role_id = urr.rl_role_id WHERE urr.pr_id = $1 AND UPPER(rm.rm_role_name) IN ('SUPER-ADMIN', 'HR-ADMIN')`,
  [managerPrId]
);

const isAdmin = roleResult.rows.length > 0;
    const params = [];
    let paramIndex = 1;
    let whereConditions = `employee.or_is_active = TRUE`;

    if (!isAdmin) {
      whereConditions += ` AND lr.lr_reporting_to = $${paramIndex}`;
      params.push(managerPrId);
      paramIndex++;
    }

    if (employee_id) {
      whereConditions += ` AND (employee.or_emp_id::TEXT ILIKE $${paramIndex} OR employee.or_organization_name ILIKE $${paramIndex} OR employee.or_official_email ILIKE $${paramIndex} OR employee.or_official_contact ILIKE $${paramIndex} OR lr.request_id::TEXT ILIKE $${paramIndex})`;
      params.push(`%${employee_id}%`);
      paramIndex++;
    }
    if (request_status) {
      whereConditions += ` AND LOWER(ls.ls_leave_status_name) = LOWER($${paramIndex})`;
      params.push(request_status);
      paramIndex++;
    }
    if (leave_type_code) {
      whereConditions += ` AND LOWER(lt.lt_leave_type_code) = LOWER($${paramIndex})`;
      params.push(leave_type_code);
      paramIndex++;
    }

    const countResult = await db.query(
      `SELECT COUNT(*) AS total FROM public.leave_requests lr INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id INNER JOIN public.organizations manager ON manager.or_id = employee.or_reporting_to_id INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id WHERE ${whereConditions}`,
      params
    );

    const total = Number(countResult.rows[0].total);
    const dataParams = [...params, limit, offset];

    const result = await db.query(
      `SELECT lr.lr_leave_request_id, lr.lr_pr_id, lr.request_id, lr.lr_reporting_to, employee.or_id AS employee_or_id, employee.or_emp_id AS employee_id, employee.or_official_email, employee.or_official_contact, pr.pr_first_name, pr.pr_last_name, lr.lr_leave_type_id, lt.lt_leave_type_code, lt.lt_leave_type_name, lt.lt_total_days_per_year, lt.lt_is_paid, TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date, TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date, lr.lr_total_days,lr.lr_total_days, lr.lr_is_half_day, lr.lr_half_day, lr.lr_from_time, lr.lr_to_time, lr.lr_reason, lr.lr_reason, lr.lr_status_id, ls.ls_leave_status_name AS request_status, lr.lr_ismailfromrequester, lr.lr_applied_at, lr.lr_approver_by, lr.lr_approver_at, lr.lr_approver_remark, lr.lr_ismailfromapprover, lr.lr_cancelled_at, lr.lr_cancellation_reason, lr.lr_created_at, lr.lr_created_by, lr.lr_updated_at, lr.lr_updated_by
      FROM public.leave_requests lr
      INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id
      INNER JOIN public.Personal pr ON pr.pr_id = lr.lr_pr_id
      INNER JOIN public.organizations manager ON manager.or_id = employee.or_reporting_to_id
      INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
      INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
      WHERE ${whereConditions}
      ORDER BY CASE WHEN LOWER(ls.ls_leave_status_name) = 'pending' THEN 0 WHEN LOWER(ls.ls_leave_status_name) = 'approved' THEN 1 WHEN LOWER(ls.ls_leave_status_name) = 'rejected' THEN 2 WHEN LOWER(ls.ls_leave_status_name) = 'cancelled' THEN 3 ELSE 4 END, lr.lr_created_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      dataParams
    );

    const totalPages = limit > 0 ? Math.ceil(total / limit) : 0;
    const hasNextPage = page < totalPages;
    const hasPreviousPage = page > 1;

    return res.status(200).json({
      success: true,
      data: result.rows,
      pagination: {
        page,
        limit,
        offset,
        totalRecords: total,
        totalPages,
        hasNextPage,
        hasPreviousPage,
        nextPage: hasNextPage ? page + 1 : null,
        previousPage: hasPreviousPage ? page - 1 : null,
      },
    });
  } catch (error) {
    console.error("getManagerLeaveRequests Error:", error);
    return handleDbError(res, error);
  }
};

// exports.getLeaveRequestsByReportingToId = async (req, res) => {
//   try {
//     const managerPrId = getLoggedInPrId(req);

//     let page = parseInt(req.query.page, 10);
//     let limit = parseInt(req.query.limit, 10);

//     if (!Number.isInteger(page) || page < 1) page = 1;
//     if (!Number.isInteger(limit) || limit < 1) limit = 10;
//     if (limit > 1000) limit = 1000;

//     const offset = (page - 1) * limit;
//     const { employee_id, request_status, leave_type_code } = req.query;

//     const params = [];
//     let paramIndex = 1;
//     let whereConditions = `employee.or_is_active = TRUE`;

//     whereConditions += ` AND lr.lr_reporting_to = $${paramIndex}`;
//     params.push(managerPrId);
//     paramIndex++;

//     if (employee_id) {
//       whereConditions += ` AND (employee.or_emp_id::TEXT ILIKE $${paramIndex} OR employee.or_organization_name ILIKE $${paramIndex} OR employee.or_official_email ILIKE $${paramIndex} OR employee.or_official_contact ILIKE $${paramIndex} OR lr.request_id::TEXT ILIKE $${paramIndex})`;
//       params.push(`%${employee_id}%`);
//       paramIndex++;
//     }
//     if (request_status) {
//       whereConditions += ` AND LOWER(ls.ls_leave_status_name) = LOWER($${paramIndex})`;
//       params.push(request_status);
//       paramIndex++;
//     }
//     if (leave_type_code) {
//       whereConditions += ` AND LOWER(lt.lt_leave_type_code) = LOWER($${paramIndex})`;
//       params.push(leave_type_code);
//       paramIndex++;
//     }

//     const countResult = await db.query(
//       `SELECT COUNT(*) AS total FROM public.leave_requests lr INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id INNER JOIN public.organizations manager ON manager.or_id = employee.or_reporting_to_id INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id WHERE ${whereConditions}`,
//       params
//     );

//     const total = Number(countResult.rows[0].total);
//     const dataParams = [...params, limit, offset];

//     const result = await db.query(
//       `SELECT lr.lr_total_days, lr.lr_is_half_day, lr.lr_half_day, lr.lr_from_time, lr.lr_to_time,lr.lr_leave_request_id, lr.lr_pr_id, lr.request_id, lr.lr_reporting_to, employee.or_id AS employee_or_id, employee.or_emp_id AS employee_id, employee.or_official_email, employee.or_official_contact, pr.pr_first_name, pr.pr_last_name, lr.lr_leave_type_id, lt.lt_leave_type_code, lt.lt_leave_type_name, lt.lt_total_days_per_year, lt.lt_is_paid, TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date, TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date, lr.lr_total_days, lr.lr_reason, lr.lr_status_id, ls.ls_leave_status_name AS request_status, lr.lr_ismailfromrequester, lr.lr_applied_at, lr.lr_approver_by, lr.lr_approver_at, lr.lr_approver_remark, lr.lr_ismailfromapprover, lr.lr_cancelled_at, lr.lr_cancellation_reason, lr.lr_created_at, lr.lr_created_by, lr.lr_updated_at, lr.lr_updated_by
//       FROM public.leave_requests lr
//       INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id
//       INNER JOIN public.Personal pr ON pr.pr_id = lr.lr_pr_id
//       INNER JOIN public.organizations manager ON manager.or_id = employee.or_reporting_to_id
//       INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
//       INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
//       WHERE ${whereConditions}
//       ORDER BY CASE WHEN LOWER(ls.ls_leave_status_name) = 'pending' THEN 0 WHEN LOWER(ls.ls_leave_status_name) = 'approved' THEN 1 WHEN LOWER(ls.ls_leave_status_name) = 'rejected' THEN 2 WHEN LOWER(ls.ls_leave_status_name) = 'cancelled' THEN 3 ELSE 4 END, lr.lr_created_at DESC
//       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
//       dataParams
//     );

//     const totalPages = limit > 0 ? Math.ceil(total / limit) : 0;
//     const hasNextPage = page < totalPages;
//     const hasPreviousPage = page > 1;

//     return res.status(200).json({
//       success: true,
//       data: result.rows,
//       pagination: {
//         page,
//         limit,
//         offset,
//         totalRecords: total,
//         totalPages,
//         hasNextPage,
//         hasPreviousPage,
//         nextPage: hasNextPage ? page + 1 : null,
//         previousPage: hasPreviousPage ? page - 1 : null,
//       },
//     });
//   } catch (error) {
//     console.error("getManagerLeaveRequests Error:", error);
//     return handleDbError(res, error);
//   }
// };

exports.getLeaveRequestsByReportingToId = async (req, res) => {
    try {
        const managerPrId = getLoggedInPrId(req);

        // ============================================================
        // CUSTOM PAGINATION
        // ============================================================
        let page = parseInt(req.query.page, 10);
        let limit = parseInt(req.query.limit, 10);

        if (!Number.isInteger(page) || page < 1) {
            page = 1;
        }

        if (!Number.isInteger(limit) || limit < 1) {
            limit = 10;
        }

        if (limit > 1000) {
            limit = 1000;
        }

        const offset = (page - 1) * limit;

        const {
            employee_id,
            request_status,
            leave_type_code
        } = req.query;

        // ============================================================
        // BUILD WHERE CONDITIONS
        // ============================================================
        const params = [];
        let paramIndex = 1;

        let whereConditions = `
            employee.or_is_active = TRUE
        `;

        // ============================================================
        // ALWAYS SHOW ONLY LEAVES REPORTED TO CURRENT USER
        // ============================================================
        whereConditions += `
            AND lr.lr_reporting_to = $${paramIndex}
        `;

        params.push(managerPrId);
        paramIndex++;

        // ============================================================
        // EMPLOYEE / REQUEST SEARCH
        // ============================================================
        if (employee_id) {
            whereConditions += `
                AND (
                    employee.or_emp_id::TEXT ILIKE $${paramIndex}
                    OR employee.or_organization_name ILIKE $${paramIndex}
                    OR employee.or_official_email ILIKE $${paramIndex}
                    OR employee.or_official_contact ILIKE $${paramIndex}
                    OR lr.request_id::TEXT ILIKE $${paramIndex}
                )
            `;

            params.push(`%${employee_id}%`);
            paramIndex++;
        }

        // ============================================================
        // STATUS FILTER
        // ============================================================
        if (request_status) {
            whereConditions += `
                AND LOWER(ls.ls_leave_status_name) = LOWER($${paramIndex})
            `;

            params.push(request_status);
            paramIndex++;
        }

        // ============================================================
        // LEAVE TYPE FILTER
        // ============================================================
        if (leave_type_code) {
            whereConditions += `
                AND LOWER(lt.lt_leave_type_code) = LOWER($${paramIndex})
            `;

            params.push(leave_type_code);
            paramIndex++;
        }

        // ============================================================
        // TOTAL COUNT
        // ============================================================
        const countResult = await db.query(
            `
            SELECT COUNT(*) AS total
            FROM public.leave_requests lr

            INNER JOIN public.organizations employee
                ON employee.pr_id = lr.lr_pr_id

            INNER JOIN public.organizations manager
                ON manager.or_id = employee.or_reporting_to_id

            INNER JOIN public.leave_types lt
                ON lt.lt_leave_type_id = lr.lr_leave_type_id

            INNER JOIN public.leave_status ls
                ON ls.ls_leave_status_id = lr.lr_status_id

            WHERE ${whereConditions}
            `,
            params
        );

        const total = Number(countResult.rows[0].total);

        // ============================================================
        // PAGINATION PARAMETERS
        // ============================================================
        const dataParams = [
            ...params,
            limit,
            offset
        ];

        // ============================================================
        // FETCH DATA
        // ============================================================
        const result = await db.query(
            `
            SELECT
                lr.lr_leave_request_id,
                lr.lr_pr_id,
                lr.request_id,
                lr.lr_reporting_to,

                employee.or_id AS employee_or_id,
                employee.or_emp_id AS employee_id,
                employee.or_official_email,
                employee.or_official_contact,

                pr.pr_first_name,
                pr.pr_last_name,

                lr.lr_leave_type_id,
                lt.lt_leave_type_code,
                lt.lt_leave_type_name,
                lt.lt_total_days_per_year,
                lt.lt_is_paid,

                TO_CHAR(
                    lr.lr_from_date,
                    'YYYY-MM-DD'
                ) AS lr_from_date,

                TO_CHAR(
                    lr.lr_to_date,
                    'YYYY-MM-DD'
                ) AS lr_to_date,

                lr.lr_total_days,
                      lr.lr_is_half_day,
                lr.lr_half_day,
                lr.lr_from_time,
                lr.lr_to_time,
                lr.lr_reason,

                lr.lr_status_id,
                ls.ls_leave_status_name AS request_status,

                lr.lr_ismailfromrequester,
                lr.lr_applied_at,

                lr.lr_approver_by,
                lr.lr_approver_at,
                lr.lr_approver_remark,
                lr.lr_ismailfromapprover,

                lr.lr_cancelled_at,
                lr.lr_cancellation_reason,

                lr.lr_created_at,
                lr.lr_created_by,
                lr.lr_updated_at,
                lr.lr_updated_by

            FROM public.leave_requests lr

            INNER JOIN public.organizations employee
                ON employee.pr_id = lr.lr_pr_id

            INNER JOIN public.Personal pr
                ON pr.pr_id = lr.lr_pr_id

            INNER JOIN public.organizations manager
                ON manager.or_id = employee.or_reporting_to_id

            INNER JOIN public.leave_types lt
                ON lt.lt_leave_type_id = lr.lr_leave_type_id

            INNER JOIN public.leave_status ls
                ON ls.ls_leave_status_id = lr.lr_status_id

            WHERE ${whereConditions}

            ORDER BY
                CASE
                    WHEN LOWER(ls.ls_leave_status_name) = 'pending'
                        THEN 0

                    WHEN LOWER(ls.ls_leave_status_name) = 'approved'
                        THEN 1

                    WHEN LOWER(ls.ls_leave_status_name) = 'rejected'
                        THEN 2

                    WHEN LOWER(ls.ls_leave_status_name) = 'cancelled'
                        THEN 3

                    ELSE 4
                END,

                lr.lr_created_at DESC

            LIMIT $${paramIndex}
            OFFSET $${paramIndex + 1}
            `,
            dataParams
        );

        // ============================================================
        // PAGINATION RESPONSE
        // ============================================================
        const totalPages = limit > 0
            ? Math.ceil(total / limit)
            : 0;

        const hasNextPage = page < totalPages;
        const hasPreviousPage = page > 1;

        return res.status(200).json({
            success: true,

            data: result.rows,

            pagination: {
                page,
                limit,
                offset,

                totalRecords: total,
                totalPages,

                hasNextPage,
                hasPreviousPage,

                nextPage: hasNextPage
                    ? page + 1
                    : null,

                previousPage: hasPreviousPage
                    ? page - 1
                    : null
            }
        });

    } catch (error) {
        console.error(
            "getManagerLeaveRequests Error:",
            error
        );

        return handleDbError(res, error);
    }
};

exports.getMyReportingDetails = async (req, res) => {
  try {
    const prId = req.query.pr_id ? Number(req.query.pr_id) : getLoggedInPrId(req);

    if (!Number.isInteger(prId) || prId <= 0) {
      return errorResponse(res, "Valid pr_id is required.", 400);
    }
    assertSelfOrAdmin(req, prId);

    const result = await db.query(
      `SELECT o.Pr_Id AS employee_pr_id, p.Pr_First_Name AS employee_first_name, p.Pr_Last_Name AS employee_last_name, p.Pr_Email AS employee_email, p.Pr_Contact AS employee_contact, o.Or_Emp_Id AS employee_id, o.Or_Official_Email AS employee_official_email, o.Or_Official_Contact AS employee_official_contact, o.Or_Organization_Name AS employee_organization_name, o.Or_Organization_Location AS employee_organization_location, o.Or_Joining_Date AS employee_joining_date, o.Or_Department_Id AS employee_department_id, o.Or_Designation_Id AS employee_designation_id, o.Or_Employee_Type_Id AS employee_type_id,
      r.Pr_Id AS reporting_pr_id, r.Pr_First_Name AS reporting_first_name, r.Pr_Last_Name AS reporting_last_name, r.Pr_Email AS reporting_email, r.Pr_Contact AS reporting_contact, ro.Or_Emp_Id AS reporting_employee_id, ro.Or_Official_Email AS reporting_official_email, ro.Or_Official_Contact AS reporting_official_contact, ro.Or_Organization_Name AS reporting_organization_name, ro.Or_Organization_Location AS reporting_organization_location, ro.Or_Joining_Date AS reporting_joining_date, ro.Or_Department_Id AS reporting_department_id, ro.Or_Designation_Id AS reporting_designation_id, ro.Or_Employee_Type_Id AS reporting_type_id
      FROM organizations o
      LEFT JOIN personal p ON p.Pr_Id = o.Pr_Id
      LEFT JOIN personal r ON r.Pr_Id = o.Or_Reporting_To_Id
      LEFT JOIN organizations ro ON ro.Pr_Id = o.Or_Reporting_To_Id
      WHERE o.Pr_Id = $1`,
      [prId]
    );

    return successResponse(res, 200, result.rows[0] || null);
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getReportingLeaveStatusCounts = async (req, res) => {
  try {
    const reportingTo = Number(req.params.id);

    if (!Number.isInteger(reportingTo) || reportingTo <= 0) {
      return errorResponse(res, 400, "Invalid reporting user ID");
    }
    assertSelfOrAdmin(req, reportingTo);

    const result = await db.query(
      `SELECT ls.ls_leave_status_id AS status_id, ls.ls_leave_status_name AS status, COUNT(lr.lr_leave_request_id) AS total_count FROM public.leave_status ls LEFT JOIN public.leave_requests lr ON lr.lr_status_id = ls.ls_leave_status_id AND lr.lr_reporting_to = $1 GROUP BY ls.ls_leave_status_id, ls.ls_leave_status_name ORDER BY ls.ls_leave_status_id`,
      [reportingTo]
    );

    return successResponse(res, 200, result.rows, "Leave status counts fetched successfully");
  } catch (error) {
    return handleDbError(res, error);
  }
};

module.exports.getLoggedInPrId = getLoggedInPrId;
module.exports.calculateTotalDays = calculateTotalDays;
module.exports.validateYear = validateYear;

exports.getPendingApprovals = async (req, res) => {
  try {
    const approverPrId = getLoggedInPrId(req);
    const { page, limit } = getPaginationParams(req);
    const result = await approvalService.getPendingApprovals({
      approverPrId,
      requestType: "LEAVE",
      page,
      limit,
    });
    const mapped = await Promise.all(
      result.items.map(async (item) => {
        const rows = await sequelize.query(
          `SELECT lr.lr_leave_request_id AS request_id, lr.lr_pr_id, lr.lr_leave_type_id,
                  lr.lr_from_date, lr.lr_to_date, lr.lr_total_days, lr.lr_reason,
                  lr.lr_applied_at, ls.ls_leave_status_name AS request_status,
                  lt.lt_leave_type_name, lt.lt_leave_type_code,
                  o.or_emp_id AS employee_id, o.or_organization_name AS employee_name
             FROM public.leave_requests lr
             JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
             JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
             LEFT JOIN public.organizations o ON o.pr_id = lr.lr_pr_id
            WHERE lr.lr_leave_request_id = $1`,
          { bind: [item.request_id], type: QueryTypes.SELECT }
        );
        return { ...item, request: rows[0] || null };
      })
    );
    return res.status(200).json({
      success: true,
      message: mapped,
      data: result.total,
      pagination: limit,
    });
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message, error.code);
    return handleDbError(res, error);
  }
};

async function processLeaveApprovalAction(req, res, action) {
  try {
    const approverPrId = getLoggedInPrId(req);
    const requestId = Number(req.params.id);
    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, 400, "Valid leave request ID is required.");
    }

    const remarks = req.body?.remark ?? req.body?.remarks ?? null;
    const result = await sequelize.transaction(async (transaction) => {
      const rows = await sequelize.query(
        `SELECT lr.lr_leave_request_id, ls.ls_leave_status_name
           FROM public.leave_requests lr
           JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
          WHERE lr.lr_leave_request_id = $1
          FOR UPDATE OF lr`,
        { bind: [requestId], transaction, type: QueryTypes.SELECT }
      );
      if (!rows.length) {
        const error = new Error("Leave request not found.");
        error.statusCode = 404;
        throw error;
      }
      if (!["pending", "in review"].includes(String(rows[0].ls_leave_status_name).toLowerCase())) {
        const error = new Error(`Leave request is not pending (status: ${rows[0].ls_leave_status_name}).`);
        error.statusCode = 409;
        throw error;
      }

      // Block approval if the employee is marked Present on any leave date
      if (action === "approve") {
  const blockedDays = await sequelize.query(
    `SELECT TO_CHAR(d.day, 'DD-MM-YYYY') AS date_text,
            s.status_name AS status
       FROM public.leave_requests lr
       JOIN public.organizations o ON o.pr_id = lr.lr_pr_id
       CROSS JOIN LATERAL generate_series(
              lr.lr_from_date::date,
              lr.lr_to_date::date,
              INTERVAL '1 day'
            ) AS d(day)
       LEFT JOIN public.daily_attendance da
         ON da.emp_id = TRIM(o.or_emp_id)
        AND da.attendance_date = d.day::date
        AND da.is_current = TRUE
       LEFT JOIN public.attendence_status s ON s.id = da.status_id
      WHERE lr.lr_leave_request_id = $1
        AND CASE
              /* past dates: only Absent or Half Day */
              WHEN d.day::date < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date
                THEN COALESCE(LOWER(TRIM(s.status_name)), '')
                     NOT IN ('absent', 'half day', 'holiday', 'weekly off')
              /* today and future: block only if Present */
              ELSE COALESCE(LOWER(TRIM(s.status_name)), '') = 'present'
            END
      ORDER BY d.day`,
    { bind: [requestId], transaction, type: QueryTypes.SELECT }
  );

  if (blockedDays.length) {
    const details = blockedDays
      .map((d) => `${d.date_text} (${d.status || "no attendance record"})`)
      .join(", ");
    const error = new Error(`Leave cannot be approved. Attendance on: ${details}.`);
    error.statusCode = 409;
    throw error;
  }
}

      const params = {
        requestTypeCode: "LEAVE",
        requestId,
        approverPrId,
        remarks,
        transaction,
      };

      return action === "approve"
        ? approvalService.processApproval(params)
        : approvalService.processRejection(params);
    });

    const message =
      action === "reject"
        ? "Leave request rejected."
        : result.finalApproved
          ? "Leave approved successfully."
          : "Approval recorded; workflow continues.";

    return successResponse(res, 200, result, message);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message, error.code);
    return handleDbError(res, error);
  }
}

exports.approveLeave = (req, res) => processLeaveApprovalAction(req, res, "approve");
exports.rejectLeave = (req, res) => processLeaveApprovalAction(req, res, "reject");