const db = require("../models");
const { Op, Sequelize } = require("sequelize");
const sendEmail = require("../utils/mailer");
const approvalService = require("./approvalService");
const {
  recalculateAttendanceForRegularization,
  deactivateRegularizationLogs,
} = require("../services/recalculateAttendanceService");
const { revertVersionedRow } = require("../services/attendanceVersioning");

const NOW_IST = Sequelize.literal(
  "CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata'"
);

const STATUS_ABSENT = 2;

const WEEKDAY_EXPECTED_HOURS = "09:18:00";
const WEEKEND_EXPECTED_HOURS = "00:00:00";

function createError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function normalizeAttendanceDate(value) {
  if (!value) {
    throw createError("attendanceDate is required");
  }

  const valueString = String(value).trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(valueString)) {
    throw createError("Invalid attendanceDate. Use YYYY-MM-DD");
  }

  const [y, mo, d] = valueString.split("-").map(Number);
  const check = new Date(Date.UTC(y, mo - 1, d));

  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d
  ) {
    throw createError("Invalid attendanceDate");
  }

  return valueString;
}

function getExpectedHours(attendanceDate) {
  const [y, mo, d] = attendanceDate.split("-").map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();

  if (day === 0 || day === 6) {
    return WEEKEND_EXPECTED_HOURS;
  }

  return WEEKDAY_EXPECTED_HOURS;
}

function normalizePunchTime(value) {
  if (!value) {
    return null;
  }

  const valueString = String(value).trim();

  const match = valueString.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/
  );

  if (!match) {
    throw createError("Invalid punchTime. Use YYYY-MM-DD HH:mm:ss");
  }

  const [, year, month, day, hour, minute, second = "00"] = match;

  const check = new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second)
    )
  );

  if (
    check.getUTCFullYear() !== Number(year) ||
    check.getUTCMonth() !== Number(month) - 1 ||
    check.getUTCDate() !== Number(day) ||
    check.getUTCHours() !== Number(hour) ||
    check.getUTCMinutes() !== Number(minute) ||
    check.getUTCSeconds() !== Number(second)
  ) {
    throw createError("Invalid punchTime");
  }

  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

/**
 * LEGACY ONLY.
 *
 * Regularizations approved BEFORE attendance rows were versioned updated the
 * existing row in place and saved a JSON snapshot in
 * AttendanceRegularizationBackup. Reverting those still restores from that
 * snapshot. New approvals never create a backup: the superseded original row
 * (is_current = false) is the backup, see services/attendanceVersioning.js.
 */
async function restoreAttendanceRow(
  Model,
  snapshot,
  empId,
  attendanceDate,
  transaction
) {
  // default scope = current row only
  const current = await Model.findOne({
    where: { emp_id: String(empId), attendance_date: attendanceDate },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  if (!snapshot) {
    if (current) {
      await current.destroy({ transaction });
    }

    return;
  }

  const values = {
    emp_id: snapshot.emp_id || String(empId),
    attendance_date: snapshot.attendance_date || attendanceDate,
    punch_in: snapshot.punch_in || null,
    punch_out: snapshot.punch_out || null,
    total_hours: snapshot.total_hours || "00:00:00",
    expected_hours:
      snapshot.expected_hours || getExpectedHours(attendanceDate),
    late_arrival: snapshot.late_arrival || 0,
    is_late_arrived: Boolean(snapshot.is_late_arrived),
    early_go: snapshot.early_go || 0,
    is_early_gone: Boolean(snapshot.is_early_gone),
    status_id: snapshot.status_id || STATUS_ABSENT,
    is_regularized: false,
    regularization_id: null,
    regularized_at: null,
    regularized_by: null,
    updated_at: snapshot.updated_at || NOW_IST,
  };

  if (current) {
    await current.update(values, { transaction });
    return;
  }

  await Model.create(
    { ...values, created_at: snapshot.created_at || NOW_IST },
    { transaction }
  );
}

async function getMasters() {
  const [regularizationTypes, approvalStatuses] = await Promise.all([
    db.RegularizationType.findAll({
      where: { rt_is_active: true },
      order: [["rt_id", "ASC"]],
    }),
    db.ApprovalStatus.findAll({
      order: [["as_code", "ASC"]],
    }),
  ]);

  return { regularizationTypes, approvalStatuses };
}

async function getOrganizationEmail(prId) {
  if (!prId) {
    return null;
  }

  const organization = await db.Organizations.findOne({
    where: {
      pr_id: Number(prId),
    },
    attributes: ["pr_id", "or_official_email"],
  });

  return organization?.or_official_email
    ? String(organization.or_official_email).trim()
    : null;
}

async function getHrAdminEmails() {
  const hrUsers = await db.Personal.findAll({
    attributes: ["pr_id"],
    include: [
      {
        model: db.UserRoleRelation,
        as: "userRoles",
        attributes: ["rl_role_id"],
        required: true,
        include: [
          {
            model: db.UsrRoleMaster,
            as: "role",
            attributes: ["rm_role_id", "rm_role_name"],
            required: true,
            where: {
              rm_role_name: "HR-ADMIN",
            },
          },
        ],
      },
      {
        model: db.Organizations,
        as: "organizations",
        attributes: ["or_official_email"],
        required: true,
        where: {
          or_official_email: {
            [Op.ne]: null,
          },
        },
      },
    ],
    distinct: true,
  });

  return [
    ...new Set(
      hrUsers
        .map((user) => {
          const organizations = user.organizations;

          if (Array.isArray(organizations)) {
            return organizations
              .map((organization) => organization.or_official_email)
              .filter(Boolean);
          }

          return organizations?.or_official_email
            ? [organizations.or_official_email]
            : [];
        })
        .flat()
        .map((email) => String(email).trim())
        .filter(Boolean)
    ),
  ];
}

function formatEmailDate(value) {
  if (!value) {
    return null;
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return String(value);
  }

  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();

  let hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");

  const ampm = hours >= 12 ? "PM" : "AM";

  hours = hours % 12 || 12;

  return `${day}-${month}-${year} ${String(hours).padStart(
    2,
    "0"
  )}:${minutes} ${ampm}`;
}

function formatAttendanceDate(value) {
  if (!value) {
    return null;
  }

  const valueString = String(value).substring(0, 10);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(valueString)) {
    return valueString;
  }

  const [year, month, day] = valueString.split("-");

  return `${day}-${month}-${year}`;
}

function getEmployeeName(employee) {
  if (!employee) {
    return "";
  }

  return [employee.pr_first_name, employee.pr_last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
}

async function getRegularizationEmailData(arId, extraData = {}) {
  const request = await db.AttendanceRegularization.findOne({
    where: {
      ar_id: arId,
    },
    attributes: [
      "ar_id",
      "ar_request_id",
      "ar_pr_id",
      "ar_attendance_date",
      "ar_reason",
      "ar_status",
      "ar_manager_id",
      "ar_manager_action_at",
      "ar_manager_remarks",
      "ar_hr_id",
      "ar_hr_action_at",
      "ar_hr_remarks",
      "ar_created_at",
    ],
    include: [
      {
        model: db.Personal,
        as: "employee",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
        ],
        required: false,
        include: [
          {
            model: db.Organizations,
            as: "organizations",
            attributes: [
              "or_emp_id",
              "or_official_email",
              "or_official_contact",
            ],
            required: false,
          },
        ],
      },
      {
        model: db.Personal,
        as: "manager",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
        ],
        required: false,
        include: [
          {
            model: db.Organizations,
            as: "organizations",
            attributes: [
              "or_emp_id",
              "or_official_email",
              "or_official_contact",
            ],
            required: false,
          },
        ],
      },
      {
        model: db.AttendanceRegularizationItem,
        as: "items",
        required: false,
      },
    ],
  });

  if (!request) {
    return null;
  }

  const employee = request.employee;
  const manager = request.manager;

  const employeeOrganizations = employee?.organizations;
  const managerOrganizations = manager?.organizations;

  const employeeOrganization = Array.isArray(employeeOrganizations)
    ? employeeOrganizations[0]
    : employeeOrganizations;

  const managerOrganization = Array.isArray(managerOrganizations)
    ? managerOrganizations[0]
    : managerOrganizations;

  const items = request.items || [];

  const itemsSummary = items
    .map((item) => {
      const type = item.ari_type_code || "";

      const punchTime = item.ari_punch_time
        ? formatEmailDate(item.ari_punch_time)
        : "";

      const remarks = item.ari_remarks
        ? ` (${item.ari_remarks})`
        : "";

      if (punchTime) {
        return `${type} ${punchTime}${remarks}`;
      }

      return `${type}${remarks}`;
    })
    .join(", ");

  const employeeName = getEmployeeName(employee);
  const managerName = getEmployeeName(manager);

  const employeeEmail =
    employeeOrganization?.or_official_email ||
    employee?.pr_email ||
    null;

  const managerEmail =
    managerOrganization?.or_official_email ||
    manager?.pr_email ||
    null;

  const data = {
    request_id: request.ar_request_id,
    attendance_date: formatAttendanceDate(request.ar_attendance_date),
    applied_at: formatEmailDate(request.ar_created_at),
    acted_at:
      formatEmailDate(request.ar_hr_action_at) ||
      formatEmailDate(request.ar_manager_action_at),
    reason: request.ar_reason || "",
    items_summary: itemsSummary,
    status: request.ar_status,
    employee_name: employeeName,
    employee_id: employeeOrganization?.or_emp_id || "",
    employee_email: employeeEmail || "",
    manager_name: managerName,
    manager_id: managerOrganization?.or_emp_id || "",
    manager_email: managerEmail || "",
    recipient_name: "",
    remarks:
      extraData.remarks ||
      request.ar_hr_remarks ||
      request.ar_manager_remarks ||
      "",
    manager_remarks:
      extraData.manager_remarks ||
      request.ar_manager_remarks ||
      "",
    hr_remarks:
      extraData.hr_remarks ||
      request.ar_hr_remarks ||
      "",
    cancellation_reason:
      extraData.cancellation_reason ||
      "",
    revert_reason:
      extraData.revert_reason ||
      "",
    ...extraData,
  };

  return {
    request,
    employeeEmail,
    managerEmail,
    employeeName,
    managerName,
    data,
  };
}

async function sendRegularizationEmails(
  arId,
  templateType,
  extraData = {}
) {
  try {
    const emailInfo = await getRegularizationEmailData(
      arId,
      extraData
    );

    if (!emailInfo) {
      return;
    }

    const {
      employeeEmail,
      managerEmail,
      employeeName,
      managerName,
      data,
    } = emailInfo;

    const hrEmails = await getHrAdminEmails();

    const employeeData = {
      ...data,
      recipient_name: employeeName,
    };

    const managerData = {
      ...data,
      recipient_name: managerName,
    };

    const hrData = {
      ...data,
      recipient_name: "HR Admin",
    };

    const baseSubject =
      data.request_id ||
      `AR-${arId}`;

    const templateMap = {
      RAISED: {
        employee: "attendance_regularization_raised_employee",
        manager: "attendance_regularization_raised_manager",
        hr: "attendance_regularization_raised_hr",
      },

      MANAGER_APPROVED: {
        employee:
          "attendance_regularization_manager_approved_employee",
        manager:
          "attendance_regularization_manager_approved_manager",
        hr:
          "attendance_regularization_manager_approved_hr",
      },

      MANAGER_REJECTED: {
        employee:
          "attendance_regularization_manager_rejected_employee",
        manager:
          "attendance_regularization_manager_rejected_manager",
        hr:
          "attendance_regularization_manager_rejected_hr",
      },

      HR_APPROVED: {
        employee:
          "attendance_regularization_hr_approved_employee",
        manager:
          "attendance_regularization_hr_approved_manager",
        hr:
          "attendance_regularization_hr_approved_hr",
      },

      HR_REJECTED: {
        employee:
          "attendance_regularization_hr_rejected_employee",
        manager:
          "attendance_regularization_hr_rejected_manager",
        hr:
          "attendance_regularization_hr_rejected_hr",
      },

      CANCELLED: {
        employee:
          "attendance_regularization_cancelled_employee",
        manager:
          "attendance_regularization_cancelled_manager",
        hr:
          "attendance_regularization_cancelled_hr",
      },

      REVERTED: {
        employee:
          "attendance_regularization_reverted_employee",
        manager:
          "attendance_regularization_reverted_manager",
        hr:
          "attendance_regularization_reverted_hr",
      },
    };

    const templates = templateMap[templateType];

    if (!templates) {
      return;
    }

    const sendTasks = [];

    if (employeeEmail) {
      sendTasks.push(
        sendEmail(
          employeeEmail,
          `Attendance Regularization - ${baseSubject}`,
          templates.employee,
          employeeData
        )
      );
    }

    if (managerEmail) {
      sendTasks.push(
        sendEmail(
          managerEmail,
          `Attendance Regularization - ${baseSubject}`,
          templates.manager,
          managerData
        )
      );
    }

    for (const hrEmail of hrEmails) {
      sendTasks.push(
        sendEmail(
          hrEmail,
          `Attendance Regularization - ${baseSubject}`,
          templates.hr,
          hrData
        )
      );
    }

    await Promise.allSettled(sendTasks);
  } catch (error) {
    console.error(
      "Attendance regularization email notification failed:",
      error.message
    );
  }
}

async function raiseRequest(payload) {
  const t = await db.sequelize.transaction();

  try {
    const { prId, attendanceDate, reason, items } = payload;

    if (!prId) {
      throw createError("prId is required");
    }

    const normalizedDate = normalizeAttendanceDate(attendanceDate);

    // No future dates (today is allowed)
    const todayIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    if (String(normalizedDate).slice(0, 10) > todayIST) {
      throw createError("Regularization cannot be raised for a future date");
    }

    if (!Array.isArray(items) || items.length === 0) {
      throw createError("At least one regularization item is required");
    }

    const normalizedItems = items.map((item) => {
      const typeCode = String(item.typeCode || item.ari_type_code || "")
        .trim()
        .toUpperCase();

      if (!["PUNCH_IN", "PUNCH_OUT", "ON_DUTY"].includes(typeCode)) {
        throw createError(`Invalid regularization type: ${typeCode}`);
      }

      let punchTime = null;

      if (item.punchTime) {
        punchTime = normalizePunchTime(item.punchTime);
      }

      if (["PUNCH_IN", "PUNCH_OUT"].includes(typeCode) && !punchTime) {
        throw createError(`punchTime is required for ${typeCode}`);
      }

      return {
        typeCode,
        punchTime,
        remarks: item.remarks || item.ari_remarks || null,
      };
    });

    const employee = await db.Personal.findByPk(Number(prId), {
      transaction: t,
    });

    if (!employee) {
      throw createError("Employee not found", 404);
    }

    // Reporting manager is mandatory
    const organization = await db.Organizations.findOne({
      where: { pr_id: employee.pr_id },
      transaction: t,
    });

    if (!organization?.or_reporting_to_id) {
      throw createError("Reporting manager is not assigned. Please contact HR.");
    }

    const managerId = organization.or_reporting_to_id;

    // No holiday or weekly off
    const [dayInfo] = await db.sequelize.query(
      `
      SELECT
        EXISTS (
          SELECT 1 FROM public.holidays h
          WHERE h.holiday_date = :date
            AND COALESCE(h.is_active, TRUE) = TRUE
        ) AS is_holiday,
        (
          SELECT LOWER(TRIM(s.status_name))
          FROM public.daily_attendance da
          JOIN public.attendence_status s ON s.id = da.status_id
          WHERE da.emp_id = TRIM(:empId)
            AND da.attendance_date = :date
            AND da.is_current = TRUE
          LIMIT 1
        ) AS status
      `,
      {
        replacements: {
          date: normalizedDate,
          empId: organization.or_emp_id,
        },
        transaction: t,
        type: db.Sequelize.QueryTypes.SELECT,
      }
    );

    if (dayInfo.is_holiday || dayInfo.status === "holiday") {
      throw createError("Regularization cannot be raised for a holiday");
    }

    if (dayInfo.status === "weekly off") {
      throw createError("Regularization cannot be raised for a weekly off");
    }

    const existing = await db.AttendanceRegularization.findOne({
      where: {
        ar_pr_id: Number(prId),
        ar_attendance_date: normalizedDate,
        ar_status: {
          [Op.in]: ["PENDING_MANAGER", "PENDING_HR", "APPROVED"],
        },
      },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (existing) {
      throw createError(
        "An active regularization request already exists for this attendance date",
        409
      );
    }

    await db.sequelize.query(`SELECT pg_advisory_xact_lock(987654321)`, {
      transaction: t,
    });

    const istNow = new Date(
      Date.now() + 5.5 * 60 * 60 * 1000 // UTC + 5:30
    );
    const day = String(istNow.getUTCDate()).padStart(2, "0");
    const month = String(istNow.getUTCMonth() + 1).padStart(2, "0");
    const currentYear = istNow.getUTCFullYear();

    const datePrefix = `HR-${day}${month}${currentYear}-`;

    const maxReIdResult = await db.sequelize.query(
      `
        SELECT 
          COALESCE(
            MAX(CAST(RIGHT(ar_request_id, 3) AS INTEGER)),
            0
          ) + 1 AS next_request_id
        FROM attendance_regularization
        WHERE ar_request_id LIKE :datePrefix || '%'
        `,
      {
        replacements: { datePrefix },
        transaction: t,
        type: db.Sequelize.QueryTypes.SELECT,
      }
    );

    const nextRequestId = Number(maxReIdResult[0]?.next_request_id || 1);

    const ar_request_id = `${datePrefix}${String(nextRequestId).padStart(3, "0")}`;

    const request = await db.AttendanceRegularization.create(
      {
        ar_pr_id: Number(prId),
        ar_request_id,
        ar_attendance_date: normalizedDate,
        ar_reason: reason || null,
        ar_status: "PENDING_MANAGER",
        ar_manager_id: managerId,
        ar_created_by: Number(prId),
        ar_created_at: NOW_IST,
      },
      { transaction: t }
    );

    for (const item of normalizedItems) {
      await db.AttendanceRegularizationItem.create(
        {
          ar_id: request.ar_id,
          ari_type_code: item.typeCode,
          ari_punch_time: item.punchTime || null,
          ari_remarks: item.remarks,
          created_at: NOW_IST,
        },
        { transaction: t }
      );
    }

    await db.AttendanceRegularizationLog.create(
      {
        ar_id: request.ar_id,
        action_by: Number(prId),
        action_role: "EMPLOYEE",
        action: "RAISED",
        remarks: reason || null,
        action_at: NOW_IST,
      },
      { transaction: t }
    );

    const approval = await approvalService.submitForApproval({
      requestTypeCode: "REGULARIZATION",
      requestId: request.ar_id,
      employeePrId: Number(prId),
      transaction: t,
    });

    await t.commit();

    await sendRegularizationEmails(request.ar_id, "RAISED");

    return {
      ar_id: request.ar_id,
      ar_pr_id: request.ar_pr_id,
      ar_attendance_date: request.ar_attendance_date,
      ar_status: request.ar_status,
      ar_manager_id: request.ar_manager_id,
      approval_instance_id: Number(approval.instance.id),
      items: normalizedItems.map((item) => ({
        typeCode: item.typeCode,
        punchTime: item.punchTime,
        remarks: item.remarks,
      })),
    };
  } catch (err) {
    if (!t.finished) {
      await t.rollback();
    }

    throw err;
  }
}

async function getMyRequests(prId, options = {}) {
  const {
    limit = 10,
    offset = 0,
    status = null,
    fromDate = null,
    toDate = null,
  } = options;

  const where = {
    ar_pr_id: prId,
  };

  if (status) {
    where.ar_status = status;
  }

  if (fromDate || toDate) {
    where.ar_attendance_date = {};

    if (fromDate) {
      where.ar_attendance_date[Op.gte] = fromDate;
    }

    if (toDate) {
      where.ar_attendance_date[Op.lte] = toDate;
    }
  }

  return db.AttendanceRegularization.findAndCountAll({
    where,

    attributes: [
      "ar_id",
      "ar_request_id",
      "ar_pr_id",
      "ar_attendance_date",
      "ar_reason",
      "ar_status",
      "ar_manager_id",
      "ar_manager_action_at",
      "ar_manager_remarks",
      "ar_hr_id",
      "ar_hr_action_at",
      "ar_hr_remarks",
      "ar_company_id",
      "ar_created_by",
      "ar_updated_by",
      "ar_created_at",
      "ar_updated_at",
    ],

    include: [
      {
        model: db.Personal,
        as: "employee",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
          "pr_profile_image",
        ],
        required: false,
        include: [
          {
            model: db.Organizations,
            as: "organizations",
            attributes: [
              "or_id",
              "pr_id",
              "or_emp_id",
              "or_official_email",
              "or_official_contact",
              "or_department_id",
              "or_designation_id",
              "or_reporting_location_id",
            ],
            required: false,
          },
        ],
      },

      {
        model: db.Personal,
        as: "manager",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
        ],
        required: false,
      },

      {
        model: db.Personal,
        as: "hr",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
        ],
        required: false,
      },

      {
        model: db.AttendanceRegularizationItem,
        as: "items",
        required: false,
      },
    ],

    order: [["ar_id", "DESC"]],

    limit: Number(limit),
    offset: Number(offset),

    distinct: true,
    subQuery: false,
  });
}

async function getRequestWithItems(arId) {
  return db.AttendanceRegularization.findOne({
    where: {
      ar_id: arId,
    },

    attributes: [
      "ar_id",
      "ar_request_id",
      "ar_pr_id",
      "ar_attendance_date",
      "ar_reason",
      "ar_status",

      "ar_manager_id",
      "ar_manager_action_at",
      "ar_manager_remarks",

      "ar_hr_id",
      "ar_hr_action_at",
      "ar_hr_remarks",

      "ar_company_id",
      "ar_created_by",
      "ar_updated_by",
      "ar_created_at",
      "ar_updated_at",
    ],

    include: [
      {
        model: db.Personal,
        as: "employee",

        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
          "pr_profile_image",
        ],

        required: false,

        include: [
          {
            model: db.Organizations,
            as: "organizations",

            attributes: [
              "or_id",
              "pr_id",
              "or_emp_id",
              "or_official_email",
              "or_official_contact",
              "or_department_id",
              "or_designation_id",
              "or_reporting_location_id",
              "or_reporting_to_id",
              "or_company_id",
              "or_vendor_id",
              "or_joining_date",
              "or_leaving_date",
            ],

            required: false,
          },
        ],
      },

      {
        model: db.Personal,
        as: "manager",

        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
          "pr_profile_image",
        ],

        required: false,

        include: [
          {
            model: db.Organizations,
            as: "organizations",

            attributes: [
              "or_id",
              "pr_id",
              "or_emp_id",
              "or_official_email",
              "or_official_contact",
            ],

            required: false,
          },
        ],
      },

      {
        model: db.Personal,
        as: "hr",

        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
          "pr_profile_image",
        ],

        required: false,

        include: [
          {
            model: db.Organizations,
            as: "organizations",

            attributes: [
              "or_id",
              "pr_id",
              "or_emp_id",
              "or_official_email",
              "or_official_contact",
            ],

            required: false,
          },
        ],
      },

      {
        model: db.AttendanceRegularizationItem,
        as: "items",

        required: false,
      },

      {
        model: db.AttendanceRegularizationLog,
        as: "logs",

        separate: true,

        order: [["action_at", "DESC"]],

        required: false,
      },

      {
        model: db.AttendanceRegularizationBackup,
        as: "backup",

        required: false,
      },
    ],
  });
}

async function cancelRequest(arId, empPrId) {
  const t = await db.sequelize.transaction();

  try {
    const request = await db.AttendanceRegularization.findOne({
      where: { ar_id: arId, ar_pr_id: empPrId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!request) {
      throw createError("Regularization request not found", 404);
    }

    if (!["PENDING_MANAGER", "PENDING_HR"].includes(request.ar_status)) {
      throw createError(
        "Only pending regularization requests can be cancelled"
      );
    }

    const currentInstance = await approvalService.getCurrentInstance(
      "REGULARIZATION",
      arId,
      { transaction: t }
    );
    if (currentInstance?.status === approvalService.INSTANCE_STATUS.PENDING) {
      await approvalService.cancelWorkflow({
        requestTypeCode: "REGULARIZATION",
        requestId: arId,
        remarks: "Request cancelled by employee",
        transaction: t,
      });
    } else if (currentInstance) {
      throw createError("Approval request is no longer pending", 409);
    }

    await request.update(
      {
        ar_status: "CANCELLED",
        ar_updated_by: empPrId,
        ar_updated_at: NOW_IST,
      },
      { transaction: t }
    );

    await db.AttendanceRegularizationLog.create(
      {
        ar_id: arId,
        action_by: empPrId,
        action_role: "EMPLOYEE",
        action: "CANCELLED",
        remarks: "Request cancelled by employee",
        action_at: NOW_IST,
      },
      { transaction: t }
    );

    await t.commit();

    await sendRegularizationEmails(
      arId,
      "CANCELLED",
      {
        cancellation_reason:
          "Cancelled by employee",
      }
    );

    return request;
  } catch (err) {
    await t.rollback();
    throw err;
  }
}

async function finalizeWorkflowApproval({ transaction, requestId, actorPrId, remarks }) {
  const request = await db.AttendanceRegularization.findByPk(Number(requestId), {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!request) throw createError("Regularization request not found", 404);
  if (!["PENDING_MANAGER", "PENDING_HR", "PENDING_APPROVAL"].includes(request.ar_status)) {
    throw createError("Regularization request is not pending", 409);
  }

  const items = await db.AttendanceRegularizationItem.findAll({
    where: { ar_id: requestId },
    order: [["ari_id", "ASC"]],
    transaction,
  });
  const employee = await db.Personal.findByPk(Number(request.ar_pr_id), {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!employee) throw createError("Employee not found", 404);

  const organization = await db.Organizations.findOne({
    where: { pr_id: Number(request.ar_pr_id), or_is_active: true },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!organization) throw createError("Employee organization record not found", 404);

  const empId = String(organization.or_emp_id || "").trim();
  if (!empId) throw createError("Attendance employee ID is not configured for this employee");

  const attendanceDate = normalizeAttendanceDate(request.ar_attendance_date);
  await db.AttendanceRegularizationBackup.destroy({
    where: { ar_id: requestId },
    transaction,
  });

  const attendance = await recalculateAttendanceForRegularization({
    transaction,
    prId: Number(request.ar_pr_id),
    empId,
    attendanceDate,
    requestId: Number(requestId),
    hrPrId: Number(actorPrId),
    items,
  });

  await request.update(
    {
      ar_status: "APPROVED",
      ar_hr_id: Number(actorPrId),
      ar_hr_action_at: NOW_IST,
      ar_hr_remarks: remarks || null,
      ar_updated_by: Number(actorPrId),
      ar_updated_at: NOW_IST,
    },
    { transaction }
  );
  await db.AttendanceRegularizationLog.create(
    {
      ar_id: Number(requestId),
      action_by: Number(actorPrId),
      action_role: "APPROVER",
      action: "APPROVED",
      remarks: remarks || null,
      action_at: NOW_IST,
    },
    { transaction }
  );

  return {
    ar_id: Number(requestId),
    status: "APPROVED",
    emp_id: empId,
    attendance_date: attendanceDate,
    attendance,
    regularized: true,
  };
}

async function workflowAction(arId, approverPrId, action, remarks) {
  const t = await db.sequelize.transaction();
  try {
    const request = await db.AttendanceRegularization.findByPk(arId, {
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!request) throw createError("Regularization request not found", 404);
    if (!["PENDING_MANAGER", "PENDING_HR", "PENDING_APPROVAL"].includes(request.ar_status)) {
      throw createError("Regularization request is not pending", 409);
    }

    const normalizedAction = String(action || "").trim().toUpperCase();
    if (!["APPROVED", "REJECTED"].includes(normalizedAction)) {
      throw createError("Action must be APPROVED or REJECTED");
    }

    const result = normalizedAction === "APPROVED"
      ? await approvalService.processApproval({
          requestTypeCode: "REGULARIZATION",
          requestId: arId,
          approverPrId,
          remarks: remarks || null,
          transaction: t,
        })
      : await approvalService.processRejection({
          requestTypeCode: "REGULARIZATION",
          requestId: arId,
          approverPrId,
          remarks: remarks || null,
          transaction: t,
        });

    await t.commit();
    const event = normalizedAction === "REJECTED"
      ? "HR_REJECTED"
      : result.finalApproved
        ? "HR_APPROVED"
        : "MANAGER_APPROVED";
    await sendRegularizationEmails(arId, event, {
      remarks: remarks || "",
      manager_remarks: remarks || "",
      hr_remarks: remarks || "",
    });

    return {
      ar_id: Number(arId),
      status: result.finalApproved
        ? "APPROVED"
        : normalizedAction === "REJECTED"
          ? "REJECTED"
          : request.ar_status,
      approval: result,
    };
  } catch (err) {
    if (!t.finished) await t.rollback();
    throw err;
  }
}

async function notifyWorkflowAction(arId, action, remarks) {
  await sendRegularizationEmails(arId, action, {
    remarks: remarks || "",
    manager_remarks: remarks || "",
    hr_remarks: remarks || "",
  });
}

async function getPendingForManager(managerPrId, options = {}) {
  const {
    limit = 10,
    offset = 0,
    fromDate = null,
    toDate = null,
  } = options;

  const where = {
    ar_manager_id: managerPrId,
  };

  if (fromDate || toDate) {
    where.ar_attendance_date = {};

    if (fromDate) {
      where.ar_attendance_date[Op.gte] = fromDate;
    }

    if (toDate) {
      where.ar_attendance_date[Op.lte] = toDate;
    }
  }

  return db.AttendanceRegularization.findAndCountAll({
    where,

    attributes: [
      "ar_id",
      "ar_request_id",
      "ar_pr_id",
      "ar_attendance_date",
      "ar_reason",
      "ar_status",
      "ar_manager_id",
      "ar_manager_action_at",
      "ar_manager_remarks",
      "ar_hr_id",
      "ar_hr_action_at",
      "ar_hr_remarks",
      "ar_company_id",
      "ar_created_by",
      "ar_updated_by",
      "ar_created_at",
      "ar_updated_at",
    ],

    include: [
      {
        model: db.Personal,
        as: "employee",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
          "pr_profile_image",
        ],
        required: false,
        include: [
          {
            model: db.Organizations,
            as: "organizations",
            attributes: [
              "or_id",
              "pr_id",
              "or_emp_id",
              "or_official_email",
              "or_official_contact",
              "or_department_id",
              "or_designation_id",
              "or_reporting_location_id",
            ],
            required: false,
          },
        ],
      },
      {
        model: db.Personal,
        as: "manager",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
        ],
        required: false,
      },
      {
        model: db.Personal,
        as: "hr",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
        ],
        required: false,
      },
      {
        model: db.AttendanceRegularizationItem,
        as: "items",
        required: false,
      },
    ],

    order: [["ar_id", "DESC"]],

    limit: Number(limit),
    offset: Number(offset),

    distinct: true,
    subQuery: false,
  });
}

async function managerAction(arId, managerPrId, action, remarks) {
  const t = await db.sequelize.transaction();

  try {
    const normalizedAction = String(action || "").trim().toUpperCase();

    if (!["APPROVED", "REJECTED"].includes(normalizedAction)) {
      throw createError("Action must be APPROVED or REJECTED");
    }

    const request = await db.AttendanceRegularization.findOne({
      where: { ar_id: arId, ar_manager_id: managerPrId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!request) {
      throw createError("Regularization request not found", 404);
    }

    if (request.ar_status !== "PENDING_MANAGER") {
      throw createError("Request is not pending with manager");
    }

    const now = NOW_IST;

    await request.update(
      {
        ar_status: normalizedAction === "APPROVED" ? "PENDING_HR" : "REJECTED",
        ar_manager_action_at: now,
        ar_manager_remarks: remarks || null,
        ar_updated_by: managerPrId,
        ar_updated_at: now,
      },
      { transaction: t }
    );

    await db.AttendanceRegularizationLog.create(
      {
        ar_id: arId,
        action_by: managerPrId,
        action_role: "MANAGER",
        action: normalizedAction,
        remarks: remarks || null,
        action_at: now,
      },
      { transaction: t }
    );

    await t.commit();
    await sendRegularizationEmails(
      arId,
      normalizedAction === "APPROVED"
        ? "MANAGER_APPROVED"
        : "MANAGER_REJECTED",
      {
        remarks: remarks || "",
        manager_remarks:
          remarks || "",
      }
    );

    return request;
  } catch (err) {
    if (!t.finished) {
      await t.rollback();
    }

    throw err;
  }
}

async function getPendingForHR(options = {}) {
  const {
    limit = 10,
    offset = 0,
    fromDate = null,
    toDate = null,
  } = options;

  const where = {};

  if (fromDate || toDate) {
    where.ar_attendance_date = {};

    if (fromDate) {
      where.ar_attendance_date[Op.gte] = fromDate;
    }

    if (toDate) {
      where.ar_attendance_date[Op.lte] = toDate;
    }
  }

  return db.AttendanceRegularization.findAndCountAll({
    where,

    attributes: [
      "ar_id",
      "ar_request_id",
      "ar_pr_id",
      "ar_attendance_date",
      "ar_reason",
      "ar_status",
      "ar_manager_id",
      "ar_manager_action_at",
      "ar_manager_remarks",
      "ar_hr_id",
      "ar_hr_action_at",
      "ar_hr_remarks",
      "ar_company_id",
      "ar_created_by",
      "ar_updated_by",
      "ar_created_at",
      "ar_updated_at",
    ],

    include: [
      {
        model: db.Personal,
        as: "employee",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
          "pr_profile_image",
        ],
        required: false,
        include: [
          {
            model: db.Organizations,
            as: "organizations",
            attributes: [
              "or_id",
              "pr_id",
              "or_emp_id",
              "or_official_email",
              "or_official_contact",
              "or_department_id",
              "or_designation_id",
              "or_reporting_location_id",
            ],
            required: false,
          },
        ],
      },
      {
        model: db.Personal,
        as: "manager",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
        ],
        required: false,
      },
      {
        model: db.Personal,
        as: "hr",
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_contact",
        ],
        required: false,
      },
      {
        model: db.AttendanceRegularizationItem,
        as: "items",
        required: false,
      },
    ],

    order: [["ar_id", "DESC"]],

    limit: Number(limit),
    offset: Number(offset),

    distinct: true,
    subQuery: false,
  });
}

async function hrAction(arId, hrPrId, action, remarks) {
  const t = await db.sequelize.transaction();

  try {
    const normalizedAction = String(action || "").trim().toUpperCase();

    if (!["APPROVED", "REJECTED"].includes(normalizedAction)) {
      throw createError("Action must be APPROVED or REJECTED");
    }

    const request = await db.AttendanceRegularization.findOne({
      where: { ar_id: arId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!request) {
      throw createError("Regularization request not found", 404);
    }

    if (request.ar_status !== "PENDING_HR") {
      throw createError("Request is not pending with HR");
    }

    const now = NOW_IST;

    const items = await db.AttendanceRegularizationItem.findAll({
      where: { ar_id: arId },
      order: [["ari_id", "ASC"]],
      transaction: t,
    });

    request.setDataValue("items", items);

    if (normalizedAction === "REJECTED") {
      await request.update(
        {
          ar_status: "REJECTED",
          ar_hr_id: hrPrId,
          ar_hr_action_at: now,
          ar_hr_remarks: remarks || null,
          ar_updated_by: hrPrId,
          ar_updated_at: now,
        },
        { transaction: t }
      );

      await db.AttendanceRegularizationLog.create(
        {
          ar_id: arId,
          action_by: hrPrId,
          action_role: "HR",
          action: "REJECTED",
          remarks: remarks || null,
          action_at: now,
        },
        { transaction: t }
      );

      await t.commit();

      await sendRegularizationEmails(
        arId,
        "HR_REJECTED",
        {
          remarks: remarks || "",
          hr_remarks:
            remarks || "",
        }
      );

      return { ar_id: arId, status: "REJECTED" };
    }

    const employee = await db.Personal.findByPk(Number(request.ar_pr_id), {
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!employee) {
      throw createError("Employee not found", 404);
    }

    const organization = await db.Organizations.findOne({
      where: { pr_id: Number(request.ar_pr_id) },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!organization) {
      throw createError("Employee organization record not found", 404);
    }

    const empId = String(organization.or_emp_id || "").trim();

    if (!empId) {
      throw createError(
        "Attendance employee ID is not configured for this employee"
      );
    }

    const attendanceDate = normalizeAttendanceDate(
      request.ar_attendance_date
    );

    /*
     * Attendance rows are versioned: instead of updating the existing row,
     * recalculateAttendanceForRegularization() marks the current daily /
     * weekly / monthly row as superseded and inserts a NEW current row
     * (see services/attendanceVersioning.js). The superseded original row is
     * the backup, so no JSON snapshot is created any more.
     *
     * A leftover snapshot from an earlier approval of this same request (which
     * was reverted) must go, otherwise reverting this approval would wrongly
     * take the legacy restore path.
     */
    await db.AttendanceRegularizationBackup.destroy({
      where: { ar_id: arId },
      transaction: t,
    });

    const attendance = await recalculateAttendanceForRegularization({
      transaction: t,
      prId: Number(request.ar_pr_id),
      empId,
      attendanceDate,
      requestId: arId,
      hrPrId, // needed for regularized_by on the new row
      items,
    });

    await request.update(
      {
        ar_status: "APPROVED",
        ar_hr_id: hrPrId,
        ar_hr_action_at: now,
        ar_hr_remarks: remarks || null,
        ar_updated_by: hrPrId,
        ar_updated_at: now,
      },
      { transaction: t }
    );

    await db.AttendanceRegularizationLog.create(
      {
        ar_id: arId,
        action_by: hrPrId,
        action_role: "HR",
        action: "APPROVED",
        remarks: remarks || null,
        action_at: now,
      },
      { transaction: t }
    );

    await t.commit();

    await sendRegularizationEmails(
      arId,
      "HR_APPROVED",
      {
        remarks: remarks || "",
        hr_remarks:
          remarks || "",
      }
    );

    return {
      ar_id: arId,
      status: "APPROVED",
      emp_id: empId,
      attendance_date: attendanceDate,
      attendance,
      regularized: true,
    };
  } catch (err) {
    if (!t.finished) {
      await t.rollback();
    }

    throw err;
  }
}

async function cancelHrAction(arId, hrPrId, remarks) {
  const t = await db.sequelize.transaction();

  try {
    const request = await db.AttendanceRegularization.findOne({
      where: { ar_id: arId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (!request) {
      throw createError("Regularization request not found", 404);
    }

    if (request.ar_status !== "APPROVED") {
      throw createError("Only approved regularization requests can be reverted");
    }

    const now = NOW_IST;

    // A backup exists only for requests approved BEFORE attendance rows were
    // versioned (those were updated in place).
    const backup = await db.AttendanceRegularizationBackup.findOne({
      where: { ar_id: arId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    let empId;
    let attendanceDate;

    if (backup) {
      /* ---------- LEGACY approval: restore the in-place snapshot ---------- */
      empId = backup.emp_id;
      attendanceDate = normalizeAttendanceDate(backup.attendance_date);
      const snapshot = backup.snapshot_json || {};

      await restoreAttendanceRow(
        db.DailyAttendance,
        snapshot.daily,
        empId,
        attendanceDate,
        t
      );

      await restoreAttendanceRow(
        db.WeeklyAttendance,
        snapshot.weekly,
        empId,
        attendanceDate,
        t
      );

      await restoreAttendanceRow(
        db.MonthlyAttendance,
        snapshot.monthly,
        empId,
        attendanceDate,
        t
      );

      await backup.update(
        { restored_at: now, restored_by: hrPrId },
        { transaction: t }
      );
    } else {
      /* ---------- VERSIONED approval: bring the original rows back ---------- */
      const organization = await db.Organizations.findOne({
        where: { pr_id: Number(request.ar_pr_id) },
        transaction: t,
      });

      empId = String(organization?.or_emp_id || "").trim();

      if (!empId) {
        throw createError(
          "Attendance employee ID is not configured for this employee"
        );
      }

      attendanceDate = normalizeAttendanceDate(request.ar_attendance_date);

      const results = [];

      for (const Model of [
        db.DailyAttendance,
        db.WeeklyAttendance,
        db.MonthlyAttendance,
      ]) {
        results.push(
          await revertVersionedRow(Model, empId, attendanceDate, arId, t)
        );
      }

      if (!results.some((r) => r.regularized || r.restored)) {
        throw createError(
          "No regularized attendance row was found to revert for this request"
        );
      }
    }

    // The punches inserted into attendance_logs when this request was approved
    // must be deactivated. Otherwise the attendance cron recalculates the
    // restored original row from them and silently re-applies the regularization.
    await deactivateRegularizationLogs({
      transaction: t,
      empId,
      attendanceDate,
    });

    await request.update(
      {
        ar_status: "PENDING_HR",
        ar_hr_id: hrPrId,
        ar_hr_action_at: now,
        ar_hr_remarks: remarks || "Regularization reverted",
        ar_updated_by: hrPrId,
        ar_updated_at: now,
      },
      { transaction: t }
    );

    await db.AttendanceRegularizationLog.create(
      {
        ar_id: arId,
        action_by: hrPrId,
        action_role: "HR",
        action: "CANCELLED",
        remarks:
          remarks ||
          "Regularization reverted and original attendance restored",
        action_at: now,
      },
      { transaction: t }
    );

    await t.commit();

    await sendRegularizationEmails(
      arId,
      "REVERTED",
      {
        revert_reason:
          remarks ||
          "Wrong approval",
      }
    );

    return {
      ar_id: arId,
      status: "PENDING_HR",
      emp_id: String(empId),
      attendance_date: attendanceDate,
      restored: true,
    };
  } catch (err) {
    if (!t.finished) {
      await t.rollback();
    }
    throw err;
  }
}

module.exports = {
  getMasters,
  raiseRequest,
  getMyRequests,
  getRequestWithItems,
  cancelRequest,
  getPendingForManager,
  managerAction,
  getPendingForHR,
  hrAction,
  cancelHrAction,
  finalizeWorkflowApproval,
  workflowAction,
  notifyWorkflowAction,
};