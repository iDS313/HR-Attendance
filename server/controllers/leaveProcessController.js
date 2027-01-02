const { db } = require("../db/connectDB");
require("dotenv").config();
const { getDeviceAttendance } = require("../services/zk.service");
const sendEmail = require("../utils/mailer");
const { refreshMissingPunchVisibility } = require("../services/missingPunchAttendanceService");
const { refreshAbsentRecords } = require("../services/absentAttendanceService");
const { refreshLateEarlyRecords } = require('../services/lateEarlyAttendanceService');
const { openForMe, involvedAsApprover, loadChain } = require("../services/leaveWorkflowQueries");
const { isHrAdmin } = require("../services/leaveWorkflowService");
const {
  startChain,
  archiveChain,
  moveToNextStep,
  rejectChain,
  cancelChain,
  actOnCurrentStep,
  getHolidaySet,
  STEP,
} = require("../services/leaveWorkflowService");

const { getLeaveAttendanceConflict } = require("../services/leaveAttendanceCheck");
const { notifyLeaveEvent } = require("../services/leaveWorkflowNotifier");
// const {
//   startChain,
//   archiveChain,
//   getHolidaySet,
// } = require("../services/leaveWorkflowService");

const {
  successResponse,
  errorResponse,
  paginatedResponse,
  handleDbError,
} = require("../utils/response");
const { getPaginationParams } = require("../utils/pagination");
const { writeLeaveLog } = require("../leaveAudit");

const { Op, literal, QueryTypes, Sequelize } = require("sequelize");
const models = require("../models");
const { sequelize } = require("../db/SequelizeDB");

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

    const year = validateYear(req.query.year) || new Date().getFullYear();

    const result = await db.query(
      `SELECT $1::integer AS pr_id, $2::integer AS leave_year, COALESCE(q.total_allocated_days, 0) AS total_allocated_days, COALESCE(q.total_carry_forward_days, 0) AS total_carry_forward_days, COALESCE(q.total_pending_days, 0) AS total_pending_days, COALESCE(q.total_used_days, 0) AS total_used_days, GREATEST(COALESCE(q.total_allocated_days, 0) + COALESCE(q.total_carry_forward_days, 0) - COALESCE(q.total_used_days, 0) - COALESCE(q.total_pending_days, 0), 0) AS remaining_days, COALESCE(r.total_requests, 0) AS total_requests, COALESCE(r.pending_requests, 0) AS pending_requests, COALESCE(r.approved_requests, 0) AS approved_requests, COALESCE(r.rejected_requests, 0) AS rejected_requests, COALESCE(r.cancelled_requests, 0) AS cancelled_requests, COALESCE(u.total_unpaid_leave_days, 0) AS total_unpaid_leave_days
      FROM (SELECT lq.lq_leave_year AS leave_year, SUM(COALESCE(lq.lq_allocated_days, 0)) AS total_allocated_days, SUM(COALESCE(lq.lq_carry_forward_days, 0)) AS total_carry_forward_days, SUM(COALESCE(lq.lq_pending_days, 0)) AS total_pending_days, SUM(COALESCE(lq.lq_used_days, 0)) AS total_used_days FROM public.leave_quota lq INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lq.lq_leave_type_id WHERE lq.lq_pr_id = $1 AND lq.lq_leave_year = $2 AND lt.lt_leave_type_code = 'PL' GROUP BY lq.lq_leave_year) q
      CROSS JOIN (SELECT COUNT(*) AS total_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'pending') AS pending_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) IN ('approved', 'approved by system')) AS approved_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) IN ('rejected', 'rejected by system')) AS rejected_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'cancelled') AS cancelled_requests FROM public.leave_requests lr INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id WHERE lr.lr_pr_id = $1 AND EXTRACT(YEAR FROM lr.lr_from_date) = $2) r
      CROSS JOIN (SELECT SUM(COALESCE(lq.lq_used_days, 0)) AS total_unpaid_leave_days FROM public.leave_quota lq INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lq.lq_leave_type_id WHERE lq.lq_pr_id = $1 AND lq.lq_leave_year = $2 AND lt.lt_leave_type_code = 'LWP') u`,
      [prId, year]
    );

    return successResponse(res, 200, result.rows[0], "Leave summary fetched successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getAllEmployeesLeaveSummary = async (req, res) => {
  try {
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
        SELECT lr.lr_pr_id AS pr_id, COUNT(*) AS total_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'pending') AS pending_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) IN ('approved', 'approved by system')) AS approved_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) IN ('rejected', 'rejected by system')) AS rejected_requests, COUNT(*) FILTER (WHERE LOWER(ls.ls_leave_status_name) = 'cancelled') AS cancelled_requests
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

  let fromTime = null;
  let toTime = null;

  // Times are optional, but if one is sent, both must be valid
  if (body.from_time || body.to_time) {
    if (!TIME_REGEX.test(body.from_time || "") || !TIME_REGEX.test(body.to_time || "")) {
      fail("Send both from_time and to_time in HH:mm format, or neither.");
    }
    fromTime = body.from_time.slice(0, 5);
    toTime = body.to_time.slice(0, 5);
    if (fromTime >= toTime) fail("to_time must be greater than from_time.");
  }

  const halfDay = String(body.half_day || "").trim().toUpperCase();

  if (!["FIRST_HALF", "SECOND_HALF"].includes(halfDay)) {
    fail("half_day must be FIRST_HALF or SECOND_HALF.");
  }

  return { isHalfDay: true, halfDay, fromTime, toTime };
}

function formatDDMMYYYY(dateStr) {
  if (!dateStr) return "";
  const [year, month, day] = dateStr.split("-");
  return `${day}-${month}-${year}`;
}

// ---------------------------------------------------------------------------
// VERIFY these table/column names against your Sequelize models
// ---------------------------------------------------------------------------
// public.absent_attendance    (absent_attendance_pr_id, absent_attendance_date)
// public.half_day_attendance  (half_day_attendance_pr_id, hd_date)
// public.attendance_logs      (pr_id, punch_time)   punch_time in IST

const getTodayIST = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date()); // YYYY-MM-DD

const throwError = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
};

// Past dates: only Absent / Half Day records can be regularised by leave
const validatePastLeaveDates = async (client, prId, fromDate, toDate, isHalfDay, today) => {
  const { rows } = await client.query(
    `SELECT TO_CHAR(d, 'YYYY-MM-DD') AS leave_date,
            EXISTS (
              SELECT 1
              FROM public.organizations o
              JOIN public.daily_attendance da ON da.emp_id::text = o.or_emp_id::text
              JOIN public.attendence_status s ON s.id = da.status_id
              WHERE o.pr_id = $1
                AND o.or_is_active = TRUE
                AND da.is_current = TRUE
                AND da.attendance_date = d::date
                AND LOWER(TRIM(s.status_name)) = 'absent'
            ) AS is_absent,
            EXISTS (
              SELECT 1
              FROM public.organizations o
              JOIN public.daily_attendance da ON da.emp_id::text = o.or_emp_id::text
              JOIN public.attendence_status s ON s.id = da.status_id
              WHERE o.pr_id = $1
                AND o.or_is_active = TRUE
                AND da.is_current = TRUE
                AND da.attendance_date = d::date
                AND LOWER(TRIM(s.status_name)) = 'half day'
            ) AS is_half_day
     FROM generate_series(
            $2::date,
            LEAST($3::date, $4::date - 1),
            INTERVAL '1 day'
          ) AS d
     WHERE EXTRACT(DOW FROM d) <> 0
     ORDER BY d`,
    [prId, fromDate, toDate, today]
  );

  for (const row of rows) {
    const date = formatDDMMYYYY(row.leave_date);

    if (!row.is_absent && !row.is_half_day) {
      throwError(
        `Leave cannot be applied for ${date}. Past-date leave is allowed only for Absent or Half Day records.`
      );
    }

    if (isHalfDay && !row.is_half_day) {
      throwError(
        `Half-day leave cannot be applied for ${date}. No half-day presence found. Please apply full-day leave.`
      );
    }

    if (!isHalfDay && !row.is_absent) {
      throwError(
        `${date} is marked as Half Day. Please apply half-day leave and select First Half or Second Half.`
      );
    }
  }
};

// Today's half-day leave: exactly one punch is required
const validateTodayHalfDay = async (client, prId, empId, today) => {
  // Repeated taps within the same minute count as one punch
  const { rows } = await client.query(
    `SELECT COUNT(DISTINCT date_trunc('minute', punch_time::timestamp))::int AS punch_count
     FROM public.attendance_logs
     WHERE emp_id = $1
       AND is_active = TRUE
       AND punch_time::timestamp::date = $2::date`,
    [empId, today]
  );

  const punchCount = rows[0].punch_count;

  if (punchCount !== 1) {
    throwError(
      `Today's half-day leave is allowed only with a single punch. Punches found: ${punchCount}.`
    );
  }
};

/* Locks the request row and returns its current state. */
async function lockLeaveRequest(client, requestId) {
  const { rows } = await client.query(
    `SELECT lr.lr_leave_request_id,
            lr.lr_pr_id,
            lr.lr_is_half_day,
            TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS from_date,
            TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS to_date,
            ls.ls_leave_status_name
     FROM public.leave_requests lr
     INNER JOIN public.leave_status ls
       ON ls.ls_leave_status_id = lr.lr_status_id
     WHERE lr.lr_leave_request_id = $1
     FOR UPDATE OF lr`,
    [requestId]
  );

  if (!rows.length) {
    throwError("Leave request not found.", 404);
  }
  return rows[0];
}

/* Only requests still in the chain can be acted on. */
function assertInChain(lr, action) {
  if (String(lr.ls_leave_status_name || "").trim().toUpperCase() !== "PENDING") {
    throwError(
      `Leave cannot be ${action} because current status is ${lr.ls_leave_status_name}.`,
      400
    );
  }
}

/* Attendance is the first priority: checked before every person approval. */
async function assertAttendanceForApproval(client, lr) {
  const isHalfDay = lr.lr_is_half_day === true;

  await validatePastLeaveDates(
    client,
    lr.lr_pr_id,
    lr.from_date,
    lr.to_date,
    isHalfDay,
    getTodayIST()
  );

  const conflict = await getLeaveAttendanceConflict(client, {
    empPrId: lr.lr_pr_id,
    fromDate: lr.from_date,
    toDate: lr.to_date,
    isHalfDay,
  });

  if (conflict) {
    throwError(conflict, 400);
  }
}

exports.applyLeave = async (req, res) => {
  try {
    const prId = getLoggedInPrId(req);
    const { leave_type_id, from_date, to_date, reason } = req.body;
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
      return errorResponse(res, "from_date cannot be greater than to_date.", 400);
    }
    if (from_date.slice(0, 4) !== to_date.slice(0, 4)) {
      return errorResponse(
        res,
        "Leave request cannot span multiple years. Please submit separate requests.",
        400
      );
    }

    let half;
    try {
      half = parseHalfDayInput(req.body, from_date, to_date);
    } catch (e) {
      return errorResponse(res, e.message, e.statusCode || 400);
    }

    const year = Number(from_date.slice(0, 4));
    const today = getTodayIST();
    const [currentYear, currentMonth] = today.split("-").map(Number);

    const result = await withTransaction(async (client) => {
      const employee = await getEmployee(client, prId);
      const leaveType = await getApplicableLeaveType(client, prId, leaveTypeId, from_date, to_date);
      const leaveTypeCode = String(leaveType.lt_leave_type_code || "").trim().toUpperCase();
      const totalDays = calculateTotalDays(from_date, to_date, leaveTypeCode, half.isHalfDay);

      if (totalDays <= 0) {
        throwError(
          leaveTypeCode === "PL"
            ? "Invalid leave duration. PL leave does not count Sundays."
            : "Invalid leave duration."
        );
      }

      await validatePastLeaveDates(client, prId, from_date, to_date, half.isHalfDay, today);

      if (half.isHalfDay && from_date === today) {
        await validateTodayHalfDay(client, prId, employee.employee_id, today);
      }

      // Serialises applications until commit (no duplicate requests or request IDs)
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('leave_request_apply'))`);

      const { rows: overlapRows } = await client.query(
        `SELECT TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
                TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date
         FROM public.leave_requests lr
         INNER JOIN public.leave_status ls
           ON ls.ls_leave_status_id = lr.lr_status_id
         WHERE lr.lr_pr_id = $1
           AND LOWER(ls.ls_leave_status_name) IN ('pending', 'approved', 'approved by system')
           AND lr.lr_from_date <= $3::date
           AND lr.lr_to_date >= $2::date
           AND NOT (
                 $4::boolean = TRUE
                 AND COALESCE(lr.lr_is_half_day, FALSE) = TRUE
                 AND lr.lr_half_day <> $5
               )
         LIMIT 1`,
        [prId, from_date, to_date, half.isHalfDay, half.halfDay]
      );

      if (overlapRows.length > 0) {
        const existing = overlapRows[0];
        throwError(
          `Leave already exists from ${formatDDMMYYYY(existing.lr_from_date)} to ${formatDDMMYYYY(existing.lr_to_date)}.`,
          409
        );
      }

      await ensureEmployeeQuota(client, prId, year, prId);

      const { rows: quotaRows } = await client.query(
        `SELECT lq_id,
                COALESCE(lq_allocated_days, 0) AS allocated,
                COALESCE(lq_carry_forward_days, 0) AS carry,
                COALESCE(lq_used_days, 0) AS used,
                COALESCE(lq_pending_days, 0) AS pending
         FROM public.leave_quota
         WHERE lq_pr_id = $1
           AND lq_leave_type_id = $2
           AND lq_leave_year = $3
         FOR UPDATE`,
        [prId, leaveTypeId, year]
      );

      if (quotaRows.length === 0) {
        throwError("Leave quota could not be created.");
      }

      const quota = quotaRows[0];
      const usedDays = Number(quota.used);
      const pendingDays = Number(quota.pending);

      if (leaveTypeCode === "PL") {
        let earnedPL = 12;
        if (year === currentYear) earnedPL = Math.min(currentMonth, 12);
        if (year > currentYear) earnedPL = 0;

        const remainingPL = Math.max(0, earnedPL - usedDays - pendingDays);

        if (totalDays > remainingPL) {
          throwError(
            `PL leave limit exceeded. Available: ${remainingPL} day(s), Requested: ${totalDays} day(s).`
          );
        }
      }

      const available = Number(quota.allocated) + Number(quota.carry) - usedDays - pendingDays;

      if (Boolean(leaveType.lt_is_paid) && available < totalDays) {
        throwError(
          `Insufficient leave balance. Available: ${available}, Requested: ${totalDays}. Use Unpaid Quota.`
        );
      }

      const pendingStatusId = await getLeaveStatusId(client, "Pending");

      const pad = (n) => String(n).padStart(2, "0");
      const idPrefix = `IHR-${pad(Number(today.split("-")[2]))}${pad(currentMonth)}${currentYear}-`;

      const { rows: seqRows } = await client.query(
        `SELECT COALESCE(MAX(split_part(request_id, '-', 3)::int), 0) + 1 AS next_request_id
         FROM public.leave_requests
         WHERE request_id LIKE $1`,
        [`${idPrefix}%`]
      );
      const requestId = `${idPrefix}${String(seqRows[0].next_request_id).padStart(3, "0")}`;

      // lr_reporting_to is set by the workflow when step 1 is activated
      const { rows: insertedRows } = await client.query(
        `INSERT INTO public.leave_requests
         (lr_pr_id, lr_leave_type_id, lr_from_date, lr_to_date, lr_total_days, lr_reason,
          lr_status_id, lr_reporting_to, lr_ismailfromrequester, lr_ismailfromapprover,
          lr_applied_at, lr_created_at, lr_created_by, request_id,
          lr_is_half_day, lr_half_day, lr_from_time, lr_to_time)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, FALSE, FALSE,
                 CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $1, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          prId, leaveTypeId, from_date, to_date, totalDays, reason || null,
          pendingStatusId, requestId, half.isHalfDay, half.halfDay,
          half.fromTime, half.toTime,
        ]
      );

      const request = insertedRows[0];

      await client.query(
        `UPDATE public.leave_quota
         SET lq_pending_days = COALESCE(lq_pending_days, 0) + $1,
             lq_updated_at = CURRENT_TIMESTAMP,
             lq_updated_by = $2
         WHERE lq_id = $3`,
        [totalDays, prId, quota.lq_id]
      );

      await writeLeaveLog(client, request.lr_leave_request_id, "Created", prId);

      const holidays = await getHolidaySet(client);
      const firstStep = await startChain(client, {
        requestId: request.lr_leave_request_id,
        requesterPrId: prId,
        holidays,
        now: new Date(),
      });

      return {
        request,
        first_step_id: firstStep.lrs_id,
        leave_type: { name: leaveType.lt_leave_type_name, code: leaveTypeCode },
        total_days: totalDays,
        is_paid: Boolean(leaveType.lt_is_paid),
        available_before: Boolean(leaveType.lt_is_paid) ? available : null,
        available_after: Boolean(leaveType.lt_is_paid) ? available - totalDays : null,
      };
    });

    /* ---------- notifications, after commit ---------- */
    const requestId = result.request.lr_leave_request_id;
    try {
      await notifyLeaveEvent(db, { event: "submitted", requestId });
      await notifyLeaveEvent(db, {
        event: "step_assigned",
        requestId,
        stepId: result.first_step_id,
      });
    } catch (notifyError) {
      console.error(`[LEAVE APPLY NOTIFY ERROR] Request=${requestId}`, notifyError);
    }

    await refreshAbsentRecords();
    await refreshLateEarlyRecords();
    await refreshMissingPunchVisibility();

    return successResponse(res, 200, result, "Leave applied successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};
exports.getMyLeaveRequests = async (req, res) => {
  try {
    const prId = Number(req.query.pr_id);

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

    // Access: requester, anyone in the chain, the person whose step is open now, or HR Admin
    const { rows: access } = await db.query(
      `SELECT
         (lr.lr_pr_id = $2)
         OR ${involvedAsApprover("lr", "$2")}
         OR ${openForMe("lr", "$2")} AS is_participant
       FROM public.leave_requests lr
       WHERE lr.lr_leave_request_id = $1`,
      [requestId, prId]
    );

    if (!access.length) {
      return errorResponse(res, "Leave request not found.", 404);
    }

    if (!access[0].is_participant && !(await isHrAdmin(db, prId))) {
      return errorResponse(res, "You are not authorized to view this leave request.", 403);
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

   // Requester's organization row (active, latest)
    const employeeOrg = await Organizations.findOne({
      where: { pr_id: lr.lr_pr_id, or_is_active: true },
      order: [["or_id", "DESC"]],
    });

    // Fixed reporting manager of the requester, from the same row
    const reportingPrId = employeeOrg?.or_reporting_to_id ?? null;

    const [employeePersonal, reportingPersonal, reportingOrg] = await Promise.all([
      Personal.findOne({ where: { pr_id: lr.lr_pr_id } }),
      reportingPrId ? Personal.findOne({ where: { pr_id: reportingPrId } }) : null,
      reportingPrId
        ? Organizations.findOne({
            where: { pr_id: reportingPrId, or_is_active: true },
            order: [["or_id", "DESC"]],
          })
        : null,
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
      current_step_order: lr.lr_current_step_order ?? null,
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
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }

    const result = await withTransaction(async (client) => {
      const lr = await lockLeaveRequest(client, requestId);

      if (Number(lr.lr_pr_id) !== Number(prId)) {
        throwError("You are not authorized to cancel this leave request.", 403);
      }

      // Allowed while the chain is open. Once finally approved, the status is no longer Pending.
      assertInChain(lr, "cancelled");

      if (lr.from_date <= getTodayIST()) {
        throwError("Leave cannot be cancelled on or after the leave start date.", 400);
      }

      await cancelChain(client, { requestId, actorPrId: prId, remark: reason });

      const { rows } = await client.query(
        `SELECT lr_leave_request_id, request_id, lr_total_days
         FROM public.leave_requests
         WHERE lr_leave_request_id = $1`,
        [requestId]
      );

      return { request: rows[0] };
    });

    /* ---------- notifications, after commit ---------- */
    try {
      await notifyLeaveEvent(db, { event: "cancelled", requestId });
    } catch (notifyError) {
      console.error(`[LEAVE CANCEL NOTIFY ERROR] Request=${requestId}`, notifyError);
    }

    await refreshAbsentRecords();
    await refreshLateEarlyRecords();
    await refreshMissingPunchVisibility();

    return successResponse(res, 200, result, "Leave cancelled successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getPendingApprovals = async (req, res) => {
  try {
    const approverPrId = getLoggedInPrId(req);
    const { page, limit, offset } = getPaginationParams(req);

    const FROM_WHERE = `
      FROM public.leave_requests lr
      INNER JOIN public.leave_status ls
        ON ls.ls_leave_status_id = lr.lr_status_id
      INNER JOIN public.leave_request_steps cs
        ON cs.lrs_leave_request_id = lr.lr_leave_request_id
       AND cs.lrs_step_order = lr.lr_current_step_order
       AND cs.lrs_status = 'PENDING'
      INNER JOIN public.leave_types lt
        ON lt.lt_leave_type_id = lr.lr_leave_type_id
      LEFT JOIN LATERAL (
        SELECT o.or_emp_id, o.or_organization_name, o.or_department_id, o.or_designation_id
        FROM public.organizations o
        WHERE o.pr_id = lr.lr_pr_id
          AND o.or_is_active = TRUE
        ORDER BY o.or_id DESC
        LIMIT 1
      ) emp ON TRUE
      WHERE LOWER(ls.ls_leave_status_name) = 'pending'
        AND ${openForMe("lr", "$1")}
    `;

    const countResult = await db.query(
      `SELECT COUNT(*)::int AS total ${FROM_WHERE}`,
      [approverPrId]
    );
    const total = countResult.rows[0].total;

    const { rows } = await db.query(
      `SELECT
         lr.lr_leave_request_id,
         lr.lr_pr_id,
         lr.request_id,
         emp.or_emp_id AS employee_id,
         emp.or_organization_name AS employee_name,
         emp.or_department_id AS department_id,
         emp.or_designation_id AS designation_id,
         lr.lr_leave_type_id,
         lt.lt_leave_type_code,
         lt.lt_leave_type_name,
         lt.lt_is_paid,
         TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
         TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date,
         lr.lr_total_days,
         lr.lr_is_half_day,
         lr.lr_half_day,
         lr.lr_from_time,
         lr.lr_to_time,
         lr.lr_reason,
         lr.lr_applied_at,
         ls.ls_leave_status_id,
         ls.ls_leave_status_name,
         cs.lrs_step_order AS step_order,
         cs.lrs_due_at AS sla_due_at,
         (
           SELECT COUNT(*)::int
           FROM public.leave_request_steps x
           WHERE x.lrs_leave_request_id = lr.lr_leave_request_id
         ) AS total_steps
       ${FROM_WHERE}
       ORDER BY lr.lr_applied_at ASC
       LIMIT $2 OFFSET $3`,
      [approverPrId, limit, offset]
    );

    return res.status(200).json({ success: true, message: rows, data: total, pagination: limit });
  } catch (error) {
    return handleDbError(res, error);
  }
};
// const getTodayIST = () =>
//   new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date()); // YYYY-MM-DD



exports.approveLeave = async (req, res) => {
  try {
    const actorPrId = getLoggedInPrId(req);
    const requestId = Number(req.params.id);
    const remark = req.body?.remark || null;
    // Only HR Admin screens send override: true; the service checks the role on the step
    const isOverride = req.body?.override === true;

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }

    const result = await withTransaction(async (client) => {
      const lr = await lockLeaveRequest(client, requestId);
      assertInChain(lr, "approved");

      // 1. Authorise and record the action (first action wins)
      const step = await actOnCurrentStep(client, {
        requestId, actorPrId, action: STEP.APPROVED, remark, isOverride,
      });

      // 2. Attendance check, after authorisation. A failure rolls back the step update.
      await assertAttendanceForApproval(client, lr);

      // 3. Advance the chain, or finalise when no step is left
      const holidays = await getHolidaySet(client);
      const outcome = await moveToNextStep(client, {
        requestId,
        requesterPrId: lr.lr_pr_id,
        step,
        byPerson: true,
        actorPrId,
        remark,
        holidays,
        now: new Date(),
      });

      return {
        finished: outcome.finished,
        final_status: outcome.finished ? outcome.statusName : "Pending",
        step_id: step.lrs_id,
        step_order: step.lrs_step_order,
        next_step_id: outcome.next ? outcome.next.lrs_id : null,
        next_step_order: outcome.next ? outcome.next.lrs_step_order : null,
      };
    });

    /* ---------- notifications, after commit ---------- */
    try {
      if (result.finished) {
        await notifyLeaveEvent(db, {
          event: "final_approved",
          requestId,
          stepId: result.step_id,
        });
      } else {
        await notifyLeaveEvent(db, {
          event: "step_approved",
          requestId,
          stepId: result.step_id,
          nextStepId: result.next_step_id,
        });
      }
    } catch (notifyError) {
      console.error(`[LEAVE APPROVE NOTIFY ERROR] Request=${requestId}`, notifyError);
    }

    await refreshAbsentRecords();
    await refreshLateEarlyRecords();
    await refreshMissingPunchVisibility();

    const message = result.finished
      ? "Leave approved successfully."
      : "Step approved and forwarded to the next approver.";

    return successResponse(res, 200, result, message);
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.editLeave = async (req, res) => {
  try {
    const prId = Number(getLoggedInPrId(req));
    const requestId = Number(req.params.id);
    const { leave_type_id, from_date, to_date, reason } = req.body;
    const leaveTypeId = Number(leave_type_id);

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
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
      return errorResponse(res, "From date cannot be greater than to date.", 400);
    }
    if (from_date.slice(0, 4) !== to_date.slice(0, 4)) {
      return errorResponse(res, "Leave dates must belong to the same year.", 400);
    }

    let half;
    try {
      half = parseHalfDayInput(req.body, from_date, to_date);
    } catch (e) {
      return errorResponse(res, e.message, e.statusCode || 400);
    }

    const year = Number(from_date.slice(0, 4));
    const today = getTodayIST();
    const [currentYear, currentMonth] = today.split("-").map(Number);

    const result = await withTransaction(async (client) => {
      /* ---------- 1. Lock the request and authorise ---------- */
      const { rows: reqRows } = await client.query(
        `SELECT lr.lr_leave_request_id,
                lr.lr_pr_id,
                lr.lr_leave_type_id,
                lr.lr_total_days,
                TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS old_from_date,
                ls.ls_leave_status_name
         FROM public.leave_requests lr
         INNER JOIN public.leave_status ls
           ON ls.ls_leave_status_id = lr.lr_status_id
         WHERE lr.lr_leave_request_id = $1
         FOR UPDATE OF lr`,
        [requestId]
      );

      if (reqRows.length === 0) {
        throwError("Leave request not found.", 404);
      }

      const old = reqRows[0];

      if (Number(old.lr_pr_id) !== prId) {
        throwError("You are not authorized to edit this leave request.", 403);
      }

      const oldStatus = String(old.ls_leave_status_name || "").trim().toUpperCase();
      const EDITABLE = [
        "PENDING",
        "APPROVED",
        "APPROVED BY SYSTEM",
        "REJECTED",
        "REJECTED BY SYSTEM",
        "CANCELLED",
      ];

      if (!EDITABLE.includes(oldStatus)) {
        throwError(
          `Leave cannot be edited because current status is ${old.ls_leave_status_name}.`,
          400
        );
      }

      /* ---------- 2. Release what the old version holds ----------
         Pending: reserved days are released.
         Approved (either kind): used days are returned.
         Rejected / cancelled / system-rejected: nothing is held. */
      const oldDays = Number(old.lr_total_days);
      const oldYear = Number(old.old_from_date.slice(0, 4));

      if (oldStatus === "PENDING") {
        await client.query(
          `UPDATE public.leave_quota
           SET lq_pending_days = GREATEST(COALESCE(lq_pending_days, 0) - $1, 0),
               lq_updated_at = CURRENT_TIMESTAMP,
               lq_updated_by = $2
           WHERE lq_pr_id = $3
             AND lq_leave_type_id = $4
             AND lq_leave_year = $5`,
          [oldDays, prId, prId, old.lr_leave_type_id, oldYear]
        );
      } else if (oldStatus === "APPROVED" || oldStatus === "APPROVED BY SYSTEM") {
        await client.query(
          `UPDATE public.leave_quota
           SET lq_used_days = GREATEST(COALESCE(lq_used_days, 0) - $1, 0),
               lq_updated_at = CURRENT_TIMESTAMP,
               lq_updated_by = $2
           WHERE lq_pr_id = $3
             AND lq_leave_type_id = $4
             AND lq_leave_year = $5`,
          [oldDays, prId, prId, old.lr_leave_type_id, oldYear]
        );
      }

      /* ---------- 3. Archive the old chain ---------- */
      await archiveChain(client, requestId);

      /* ---------- 4. Validate against current rules ---------- */
      const employee = await getEmployee(client, prId);
      const leaveType = await getApplicableLeaveType(
        client, prId, leaveTypeId, from_date, to_date
      );
      const leaveTypeCode = String(leaveType.lt_leave_type_code || "").trim().toUpperCase();
      const totalDays = calculateTotalDays(from_date, to_date, leaveTypeCode, half.isHalfDay);

      if (totalDays <= 0) {
        throwError(
          leaveTypeCode === "PL"
            ? "Invalid leave duration. PL leave does not count Sundays."
            : "Invalid leave duration."
        );
      }

      await validatePastLeaveDates(client, prId, from_date, to_date, half.isHalfDay, today);

      if (half.isHalfDay && from_date === today) {
        await validateTodayHalfDay(client, prId, employee.employee_id, today);
      }

      /* Overlap with any other pending / approved request, excluding this one */
      const { rows: overlapRows } = await client.query(
        `SELECT lr.lr_leave_request_id,
                TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
                TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date
         FROM public.leave_requests lr
         INNER JOIN public.leave_status ls
           ON ls.ls_leave_status_id = lr.lr_status_id
         WHERE lr.lr_pr_id = $1
           AND lr.lr_leave_request_id <> $2
           AND LOWER(ls.ls_leave_status_name) IN ('pending', 'approved', 'approved by system')
           AND lr.lr_from_date <= $4::date
           AND lr.lr_to_date >= $3::date
           AND NOT (
                 $5::boolean = TRUE
                 AND COALESCE(lr.lr_is_half_day, FALSE) = TRUE
                 AND lr.lr_half_day <> $6
               )
         LIMIT 1`,
        [prId, requestId, from_date, to_date, half.isHalfDay, half.halfDay]
      );

      if (overlapRows.length > 0) {
        const existing = overlapRows[0];
        throwError(
          `Leave already exists from ${formatDDMMYYYY(existing.lr_from_date)} to ${formatDDMMYYYY(existing.lr_to_date)}.`,
          409
        );
      }

      await ensureEmployeeQuota(client, prId, year, prId);

      /* Lock the quota after the release above, so the balance is current */
      const { rows: quotaRows } = await client.query(
        `SELECT lq_id,
                COALESCE(lq_allocated_days, 0) AS allocated,
                COALESCE(lq_carry_forward_days, 0) AS carry,
                COALESCE(lq_used_days, 0) AS used,
                COALESCE(lq_pending_days, 0) AS pending
         FROM public.leave_quota
         WHERE lq_pr_id = $1
           AND lq_leave_type_id = $2
           AND lq_leave_year = $3
         FOR UPDATE`,
        [prId, leaveTypeId, year]
      );

      if (quotaRows.length === 0) {
        throwError("Leave quota could not be created.");
      }

      const quota = quotaRows[0];
      const usedDays = Number(quota.used);
      const pendingDays = Number(quota.pending);

      if (leaveTypeCode === "PL") {
        let earnedPL = 12;
        if (year === currentYear) earnedPL = Math.min(currentMonth, 12);
        if (year > currentYear) earnedPL = 0;

        const remainingPL = Math.max(0, earnedPL - usedDays - pendingDays);

        if (totalDays > remainingPL) {
          throwError(
            `PL leave limit exceeded. Available: ${remainingPL} day(s), Requested: ${totalDays} day(s).`
          );
        }
      }

      if (Boolean(leaveType.lt_is_paid)) {
        const available =
          Number(quota.allocated) + Number(quota.carry) - usedDays - pendingDays;

        if (available < totalDays) {
          throwError(
            `Insufficient leave balance. Available: ${available}, Requested: ${totalDays}. Use Unpaid Quota.`
          );
        }
      }

      /* ---------- 5. Rewrite the request as a new pending version ---------- */
      const pendingStatusId = await getLeaveStatusId(client, "Pending");

      const { rows: updatedRows } = await client.query(
        `UPDATE public.leave_requests
         SET lr_leave_type_id = $1,
             lr_from_date = $2,
             lr_to_date = $3,
             lr_total_days = $4,
             lr_reason = $5,
             lr_is_half_day = $6,
             lr_half_day = $7,
             lr_from_time = $8,
             lr_to_time = $9,
             lr_status_id = $10,
             lr_current_step_order = NULL,
             lr_approver_by = NULL,
             lr_approver_at = NULL,
             lr_approver_remark = NULL,
             lr_cancelled_at = NULL,
             lr_cancellation_reason = NULL,
             lr_ismailfromapprover = FALSE,
             lr_ismailfromrequester = FALSE,
             lr_updated_at = CURRENT_TIMESTAMP,
             lr_updated_by = $11
         WHERE lr_leave_request_id = $12
         RETURNING *`,
        [
          leaveTypeId,
          from_date,
          to_date,
          totalDays,
          reason || null,
          half.isHalfDay,
          half.halfDay,
          half.fromTime,
          half.toTime,
          pendingStatusId,
          prId,
          requestId,
        ]
      );

      if (updatedRows.length === 0) {
        throwError("Leave request could not be updated.");
      }

      await client.query(
        `UPDATE public.leave_quota
         SET lq_pending_days = COALESCE(lq_pending_days, 0) + $1,
             lq_updated_at = CURRENT_TIMESTAMP,
             lq_updated_by = $2
         WHERE lq_id = $3`,
        [totalDays, prId, quota.lq_id]
      );

      /* ---------- 6. Rebuild the chain from step 1 ---------- */
      const holidays = await getHolidaySet(client);
      const firstStep = await startChain(client, {
        requestId,
        requesterPrId: prId,
        holidays,
        now: new Date(),
      });

      await writeLeaveLog(client, requestId, "Updated", prId);

      return {
        request: updatedRows[0],
        previous_status: old.ls_leave_status_name,
        new_status: "Pending",
        first_step_id: firstStep.lrs_id,
        leave_type: {
          name: leaveType.lt_leave_type_name,
          code: leaveTypeCode,
        },
        total_days: totalDays,
      };
    });

    /* ---------- notifications, after commit ---------- */
    try {
      await notifyLeaveEvent(db, { event: "edited", requestId });
      await notifyLeaveEvent(db, {
        event: "step_assigned",
        requestId,
        stepId: result.first_step_id,
      });
    } catch (notifyError) {
      console.error(`[LEAVE EDIT NOTIFY ERROR] Request=${requestId}`, notifyError);
    }

    await refreshAbsentRecords();
    await refreshLateEarlyRecords();
    await refreshMissingPunchVisibility();

    return successResponse(
      res,
      200,
      result,
      "Leave request edited successfully and sent for approval again."
    );
  } catch (error) {
    console.error("[EDIT LEAVE ERROR]", error);
    return handleDbError(res, error);
  }
};

exports.rejectLeave = async (req, res) => {
  try {
    const actorPrId = getLoggedInPrId(req);
    const requestId = Number(req.params.id);
    const remark = req.body?.remark || null;
    const isOverride = req.body?.override === true;

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }

    const result = await withTransaction(async (client) => {
      const lr = await lockLeaveRequest(client, requestId);
      assertInChain(lr, "rejected");

      // Rejection ends the chain immediately and releases pending days
      const step = await rejectChain(client, {
        requestId, actorPrId, remark, isOverride,
      });

      return { request_id: requestId, step_id: step.lrs_id, step_order: step.lrs_step_order };
    });

    /* ---------- notifications, after commit ---------- */
    try {
      await notifyLeaveEvent(db, {
        event: "rejected",
        requestId,
        stepId: result.step_id,
      });
    } catch (notifyError) {
      console.error(`[LEAVE REJECT NOTIFY ERROR] Request=${requestId}`, notifyError);
    }

    await refreshAbsentRecords();
    await refreshLateEarlyRecords();
    await refreshMissingPunchVisibility();

    return successResponse(res, 200, result, "Leave rejected successfully.");
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getAllLeaveRequests = async (req, res) => {
  try {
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
      `SELECT COUNT(*) AS total
       FROM public.leave_requests lr
       INNER JOIN public.leave_status ls
         ON ls.ls_leave_status_id = lr.lr_status_id
       ${whereClause}`,
      values
    );
    const total = Number(countResult.rows[0].total || 0);

    const result = await db.query(
      `SELECT
         lr.lr_leave_request_id,
         lr.request_id,
         lr.lr_pr_id,
         employee.or_emp_id AS employee_id,
         employee.or_organization_name AS employee_name,
         employee.or_department_id AS department_id,
         employee.or_designation_id AS designation_id,
         lr.lr_leave_type_id,
         lt.lt_leave_type_code,
         lt.lt_leave_type_name,
         lt.lt_is_paid,
         TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
         TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date,
         lr.lr_total_days,
         lr.lr_is_half_day,
         lr.lr_half_day,
         lr.lr_from_time,
         lr.lr_to_time,
         lr.lr_reason,
         ls.ls_leave_status_id,
         ls.ls_leave_status_name,
         lr.lr_applied_at,
         lr.lr_approver_by,
         lr.lr_approver_at,
         lr.lr_approver_remark,
         lr.lr_cancelled_at,
         lr.lr_cancellation_reason,
         lr.lr_created_at,
         lr.lr_updated_at,
         cs.lrs_step_order AS current_step_order,
         cs.lrs_approver_pr_id AS current_approver_pr_id,
         cs.lrs_approver_role_id AS current_approver_role_id,
         cs.lrs_due_at AS sla_due_at
       FROM public.leave_requests lr
       LEFT JOIN public.organizations employee
         ON employee.pr_id = lr.lr_pr_id
        AND employee.or_is_active = TRUE
       INNER JOIN public.leave_types lt
         ON lt.lt_leave_type_id = lr.lr_leave_type_id
       INNER JOIN public.leave_status ls
         ON ls.ls_leave_status_id = lr.lr_status_id
       LEFT JOIN public.leave_request_steps cs
         ON cs.lrs_leave_request_id = lr.lr_leave_request_id
        AND cs.lrs_step_order = lr.lr_current_step_order
        AND cs.lrs_status = 'PENDING'
       ${whereClause}
       ORDER BY lr.lr_applied_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...values, limit, offset]
    );

    return res.status(200).json({
      success: true,
      message: result.rows,
      data: total,
      pagination: limit,
    });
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

    const admin = await isHrAdmin(db, managerPrId);

    const params = [];
    let paramIndex = 1;
    let whereConditions = `employee.or_is_active = TRUE`;

    // Non-admins see only requests they are involved in, or that are open for them now
    if (!admin) {
      const p = `$${paramIndex}`;
      whereConditions += ` AND (${involvedAsApprover("lr", p)} OR ${openForMe("lr", p)} OR lr.lr_pr_id = ${p})`;
      params.push(managerPrId);
      paramIndex++;
    }

    if (employee_id) {
      whereConditions += ` AND (
        employee.or_emp_id::TEXT ILIKE $${paramIndex}
        OR employee.or_organization_name ILIKE $${paramIndex}
        OR employee.or_official_email ILIKE $${paramIndex}
        OR employee.or_official_contact ILIKE $${paramIndex}
        OR lr.request_id::TEXT ILIKE $${paramIndex}
      )`;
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

    const FROM_WHERE = `
      FROM public.leave_requests lr
      INNER JOIN public.organizations employee
        ON employee.pr_id = lr.lr_pr_id
      INNER JOIN public.personal pr
        ON pr.pr_id = lr.lr_pr_id
      INNER JOIN public.leave_types lt
        ON lt.lt_leave_type_id = lr.lr_leave_type_id
      INNER JOIN public.leave_status ls
        ON ls.ls_leave_status_id = lr.lr_status_id
      LEFT JOIN public.leave_request_steps cs
        ON cs.lrs_leave_request_id = lr.lr_leave_request_id
       AND cs.lrs_step_order = lr.lr_current_step_order
       AND cs.lrs_status = 'PENDING'
      WHERE ${whereConditions}
    `;

    const countResult = await db.query(
      `SELECT COUNT(*)::int AS total ${FROM_WHERE}`,
      params
    );
    const total = countResult.rows[0].total;

    const result = await db.query(
      `SELECT
         lr.lr_leave_request_id,
         lr.lr_pr_id,
         lr.request_id,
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
         TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
         TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date,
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
         lr.lr_updated_by,
         cs.lrs_step_order AS current_step_order,
         cs.lrs_approver_pr_id AS current_approver_pr_id,
         cs.lrs_approver_role_id AS current_approver_role_id,
         cs.lrs_due_at AS sla_due_at
       ${FROM_WHERE}
       ORDER BY
         CASE
           WHEN LOWER(ls.ls_leave_status_name) = 'pending' THEN 0
           WHEN LOWER(ls.ls_leave_status_name) = 'approved' THEN 1
           WHEN LOWER(ls.ls_leave_status_name) = 'approved by system' THEN 1
           WHEN LOWER(ls.ls_leave_status_name) = 'rejected' THEN 2
           WHEN LOWER(ls.ls_leave_status_name) = 'rejected by system' THEN 2
           WHEN LOWER(ls.ls_leave_status_name) = 'cancelled' THEN 3
           ELSE 4
         END,
         lr.lr_created_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...params, limit, offset]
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
//       `SELECT COUNT(*) AS total FROM public.leave_requests lr INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id  INNER JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id INNER JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id WHERE ${whereConditions}`,
//       params
//     );

//     const total = Number(countResult.rows[0].total);
//     const dataParams = [...params, limit, offset];

//     const result = await db.query(
//       `SELECT lr.lr_total_days, lr.lr_is_half_day, lr.lr_half_day, lr.lr_from_time, lr.lr_to_time,lr.lr_leave_request_id, lr.lr_pr_id, lr.request_id, lr.lr_reporting_to, employee.or_id AS employee_or_id, employee.or_emp_id AS employee_id, employee.or_official_email, employee.or_official_contact, pr.pr_first_name, pr.pr_last_name, lr.lr_leave_type_id, lt.lt_leave_type_code, lt.lt_leave_type_name, lt.lt_total_days_per_year, lt.lt_is_paid, TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date, TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date, lr.lr_total_days, lr.lr_reason, lr.lr_status_id, ls.ls_leave_status_name AS request_status, lr.lr_ismailfromrequester, lr.lr_applied_at, lr.lr_approver_by, lr.lr_approver_at, lr.lr_approver_remark, lr.lr_ismailfromapprover, lr.lr_cancelled_at, lr.lr_cancellation_reason, lr.lr_created_at, lr.lr_created_by, lr.lr_updated_at, lr.lr_updated_by
//       FROM public.leave_requests lr
//       INNER JOIN public.organizations employee ON employee.pr_id = lr.lr_pr_id
//       INNER JOIN public.Personal pr ON pr.pr_id = lr.lr_pr_id
//       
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

    let page = parseInt(req.query.page, 10);
    let limit = parseInt(req.query.limit, 10);

    if (!Number.isInteger(page) || page < 1) page = 1;
    if (!Number.isInteger(limit) || limit < 1) limit = 10;
    if (limit > 1000) limit = 1000;

    const offset = (page - 1) * limit;
    const { employee_id, request_status, leave_type_code } = req.query;

    const params = [managerPrId];
    let paramIndex = 2;

    // Only requests this user is involved in, or that are open for them now
    let whereConditions = `
      employee.or_is_active = TRUE
      AND (
        ${involvedAsApprover("lr", "$1")}
        OR ${openForMe("lr", "$1")}
      )
    `;

    if (employee_id) {
      whereConditions += ` AND (
        employee.or_emp_id::TEXT ILIKE $${paramIndex}
        OR employee.or_organization_name ILIKE $${paramIndex}
        OR employee.or_official_email ILIKE $${paramIndex}
        OR employee.or_official_contact ILIKE $${paramIndex}
        OR lr.request_id::TEXT ILIKE $${paramIndex}
      )`;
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

    const FROM_WHERE = `
      FROM public.leave_requests lr
      INNER JOIN public.organizations employee
        ON employee.pr_id = lr.lr_pr_id
      INNER JOIN public.personal pr
        ON pr.pr_id = lr.lr_pr_id
      INNER JOIN public.leave_types lt
        ON lt.lt_leave_type_id = lr.lr_leave_type_id
      INNER JOIN public.leave_status ls
        ON ls.ls_leave_status_id = lr.lr_status_id
      LEFT JOIN public.leave_request_steps cs
        ON cs.lrs_leave_request_id = lr.lr_leave_request_id
       AND cs.lrs_step_order = lr.lr_current_step_order
       AND cs.lrs_status = 'PENDING'
      WHERE ${whereConditions}
    `;

    const countResult = await db.query(
      `SELECT COUNT(*)::int AS total ${FROM_WHERE}`,
      params
    );
    const total = countResult.rows[0].total;

    const result = await db.query(
      `SELECT
         lr.lr_leave_request_id,
         lr.lr_pr_id,
         lr.request_id,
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
         TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
         TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date,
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
         lr.lr_updated_by,
         cs.lrs_step_order AS current_step_order,
         cs.lrs_approver_pr_id AS current_approver_pr_id,
         cs.lrs_approver_role_id AS current_approver_role_id,
         cs.lrs_due_at AS sla_due_at
       ${FROM_WHERE}
       ORDER BY
         CASE
           WHEN LOWER(ls.ls_leave_status_name) = 'pending' THEN 0
           WHEN LOWER(ls.ls_leave_status_name) = 'approved' THEN 1
           WHEN LOWER(ls.ls_leave_status_name) = 'approved by system' THEN 1
           WHEN LOWER(ls.ls_leave_status_name) = 'rejected' THEN 2
           WHEN LOWER(ls.ls_leave_status_name) = 'rejected by system' THEN 2
           WHEN LOWER(ls.ls_leave_status_name) = 'cancelled' THEN 3
           ELSE 4
         END,
         lr.lr_created_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...params, limit, offset]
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
    console.error("getLeaveRequestsByReportingToId Error:", error);
    return handleDbError(res, error);
  }
};

exports.getMyReportingDetails = async (req, res) => {
  try {
    const prId = Number(req.query.pr_id);

    if (!Number.isInteger(prId) || prId <= 0) {
      return errorResponse(res, "Valid pr_id is required.", 400);
    }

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
      return errorResponse(res, "Invalid reporting user ID", 400);
    }

    const result = await db.query(
      `SELECT ls.ls_leave_status_id AS status_id, ls.ls_leave_status_name AS status, COUNT(lr.lr_leave_request_id) AS total_count FROM public.leave_status ls LEFT JOIN public.leave_requests lr
  ON lr.lr_status_id = ls.ls_leave_status_id
 AND (
   ${involvedAsApprover("lr", "$1")}
   OR ${openForMe("lr", "$1")}
 ) GROUP BY ls.ls_leave_status_id, ls.ls_leave_status_name ORDER BY ls.ls_leave_status_id`,
      [reportingTo]
    );

    return successResponse(res, 200, result.rows, "Leave status counts fetched successfully");
  } catch (error) {
    return handleDbError(res, error);
  }
};

exports.getLeaveChain = async (req, res) => {
  try {
    const prId = getLoggedInPrId(req);
    const requestId = Number(req.params.id);

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return errorResponse(res, "Valid leave request ID is required.", 400);
    }

    const { rows: access } = await db.query(
      `SELECT
         lr.lr_leave_request_id,
         lr.request_id,
         lr.lr_current_step_order,
         lr.lr_total_days,
         TO_CHAR(lr.lr_from_date, 'YYYY-MM-DD') AS lr_from_date,
         TO_CHAR(lr.lr_to_date, 'YYYY-MM-DD') AS lr_to_date,
         ls.ls_leave_status_name AS status,
         (
           (lr.lr_pr_id = $2)
           OR ${involvedAsApprover("lr", "$2")}
           OR ${openForMe("lr", "$2")}
         ) AS is_participant
       FROM public.leave_requests lr
       INNER JOIN public.leave_status ls
         ON ls.ls_leave_status_id = lr.lr_status_id
       WHERE lr.lr_leave_request_id = $1`,
      [requestId, prId]
    );

    if (!access.length) {
      return errorResponse(res, "Leave request not found.", 404);
    }

    if (!access[0].is_participant && !(await isHrAdmin(db, prId))) {
      return errorResponse(res, "You are not authorized to view this approval chain.", 403);
    }

    const steps = await loadChain(db, requestId);
    const { is_participant, ...request } = access[0];

    // Can the logged-in user act on the open step right now?
    let canAct = false;
    let openStepOrder = null;

    if (request.status && request.status.trim().toUpperCase() === "PENDING") {
      const { rows: openRows } = await db.query(
        `SELECT s.lrs_step_order, s.lrs_approver_pr_id, s.lrs_approver_role_id
         FROM public.leave_request_steps s
         INNER JOIN public.leave_requests lr
           ON lr.lr_leave_request_id = s.lrs_leave_request_id
          AND lr.lr_current_step_order = s.lrs_step_order
         WHERE s.lrs_leave_request_id = $1
           AND s.lrs_status = 'PENDING'
         LIMIT 1`,
        [requestId]
      );

      const open = openRows[0];

      if (open) {
        openStepOrder = open.lrs_step_order;

        if (open.lrs_approver_pr_id) {
          canAct = Number(open.lrs_approver_pr_id) === Number(prId);
        } else if (open.lrs_approver_role_id) {
          const { rows: roleRows } = await db.query(
            `SELECT 1 FROM public.user_role_relation
             WHERE pr_id = $1 AND rl_role_id = $2
             LIMIT 1`,
            [prId, open.lrs_approver_role_id]
          );
          canAct = roleRows.length > 0;
        }
      }
    }

    return successResponse(
      res,
      200,
      {
        ...request,
        steps,
        open_step_order: openStepOrder,
        can_act: canAct,
      },
      "Approval chain fetched successfully."
    );
  } catch (error) {
    return handleDbError(res, error);
  }
};

module.exports.getLoggedInPrId = getLoggedInPrId;
module.exports.calculateTotalDays = calculateTotalDays;
module.exports.validateYear = validateYear;