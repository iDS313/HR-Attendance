const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const { Op, literal, fn, col } = require("sequelize");
const { logModels } = require("../auditModels");
const db = require("../models");
const { sequelize } = require("../db/SequelizeDB");
const crypto = require("crypto");

const {
  Personal,
  Organizations,
  UserRoleRelation,
  UsrRoleMaster,
  Login,
  UserImage,
} = db;

const {
  successResponse,
  errorResponse,
  handleDbError,
} = require("../utils/response");

const sendNotification = require("../services/notification.services");

/* ============================================================
   LOGIN
============================================================ */

const loginController = async (req, res) => {
  try {
    let { email: identifier, password } = req.body;

    if (!identifier || !password) {
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }

    identifier = String(identifier).trim().toLowerCase();
    password = String(password).trim();

    const user = await Personal.findOne({
      where: {
        [Op.or]: [
          sequelize.where(fn("LOWER", col("personal.pr_email")), identifier),
          sequelize.where(
            fn("LOWER", col("organizations.or_emp_id")),
            identifier
          ),
          sequelize.where(
            fn("LOWER", col("organizations.or_official_email")),
            identifier
          ),
          sequelize.where(
            fn("LOWER", col("organizations.or_official_contact")),
            identifier
          ),
        ],
      },
      include: [
        {
          model: Login,
          as: "login",
          required: true,
          attributes: ["lg_id", "pr_id", "lg_password"],
        },
        {
          model: Organizations,
          as: "organizations",
          required: false,
        },
      ],
      attributes: [
        "pr_id",
        "pr_email",
        "pr_first_name",
        "pr_last_name",
        "pr_profile_image",
        "pr_is_active",
      ],
      subQuery: false,
      limit: 1,
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    if (!user.pr_is_active) {
      return res.status(401).json({
        success: false,
        message: "User account is inactive",
      });
    }

    const isMatch = await bcrypt.compare(password, user.login.lg_password);

    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const org = user.organizations?.[0] || {};

    const userImage = await UserImage.findOne({
      where: { pr_id: user.pr_id },
      attributes: ["ui_id", "ui_imagepath"],
      order: [["ui_id", "DESC"]],
    });

    const roles = (
      await UserRoleRelation.findAll({
        where: { pr_id: user.pr_id },
        include: [
          {
            model: UsrRoleMaster,
            as: "role",
            required: true,
            attributes: ["rm_role_id", "rm_role_name"],
          },
        ],
        order: [[{ model: UsrRoleMaster, as: "role" }, "rm_role_id", "ASC"],],
      })
    ).map((r) => ({
      role_id: r.role.rm_role_id,
      role_name: r.role.rm_role_name,
    }));

    const sessionId = crypto.randomUUID();
    const token = jwt.sign(
      {
        id: user.pr_id,
        emp_id: org.or_emp_id,
        role: roles.map((r) => r.role_name),
        session_id: sessionId,
      },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    const decoded = jwt.decode(token);

    const loginIp =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req.socket?.remoteAddress ||
      req.ip ||
      null;

    const userAgent = req.headers["user-agent"] || null;

    await sequelize.query(
      `
      INSERT INTO login_activity_logs
      (
        employee_id,
        employee_code,
        session_id,
        login_at,
        login_ip,
        user_agent,
        status
      )
      VALUES
      (
        :employee_id,
        :employee_code,
        :session_id,
        CURRENT_TIMESTAMP,
        :login_ip,
        :user_agent,
        'ACTIVE'
      )
      `,
      {
        replacements: {
          employee_id: user.pr_id,
          employee_code: org.or_emp_id || null,
          session_id: sessionId,
          login_ip: loginIp,
          user_agent: userAgent,
        },
      }
    );

    return res.status(200).json({
      success: true,
      message: "Login successful",
      token,
      expiresAt: decoded.exp * 1000,
      session_id: sessionId,
      user: {
        id: user.pr_id,
        name: `${user.pr_first_name || ""} ${user.pr_last_name || ""}`.trim(),
        first_name: user.pr_first_name,
        last_name: user.pr_last_name,
        email: user.pr_email,
        emp_id: org.or_emp_id,
        official_email: org.or_official_email,
        organization_email: org.or_organization_email,
        organization_name: org.or_organization_name,
        official_contact: org.or_official_contact,
        profile_image: user.pr_profile_image,
        image_id: userImage?.ui_id || null,
        image_path: userImage?.ui_imagepath || null,
        role: roles.map((r) => r.role_name),
      },
    });
  } catch (error) {
    console.error("Login Error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
      error: error.message,
    });
  }
};

const logoutController = async (req, res) => {
  try {
    const employeeId = req.user?.id;
    const sessionId = req.user?.session_id;

    if (!employeeId || !sessionId) {
      return res.status(400).json({
        success: false,
        message: "Invalid login session",
      });
    }

    const logoutIp =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req.socket?.remoteAddress ||
      req.ip ||
      null;

    // Update the existing login record
    const [updatedRows] = await sequelize.query(
      `
      UPDATE login_activity_logs
      SET
        logout_at = CURRENT_TIMESTAMP,
        logout_ip = :logout_ip,
        status = 'LOGGED_OUT',
        updated_at = CURRENT_TIMESTAMP
      WHERE
        employee_id = :employee_id
        AND session_id = :session_id
        AND status = 'ACTIVE'
      RETURNING login_log_id, login_at, logout_at, status
      `,
      {
        replacements: {
          employee_id: employeeId,
          session_id: sessionId,
          logout_ip: logoutIp,
        },
      }
    );

    if (!updatedRows || updatedRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Active login session not found or already logged out",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Logout successful",
      activity: updatedRows[0],
    });

  } catch (error) {
    console.error("Logout Error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
      error: error.message,
    });
  }
};


/* ============================================================
   CHANGE MY PASSWORD
============================================================ */

const changeMyPassword = async (req, res) => {
  try {
    const employeeId = req.user.id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }

    if (String(newPassword).length < 8) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 8 characters",
      });
    }

    const loginRow = await Login.findOne({
      where: { pr_id: employeeId },
      include: [
        {
          model: Personal,
          as: "personal",
          required: true,
          attributes: ["pr_emp_id", "pr_first_name", "pr_last_name"],
        },
      ],
    });

    if (!loginRow) {
      return res.status(404).json({
        success: false,
        message: "Employee login not found",
      });
    }

    const isMatch = await bcrypt.compare(
      String(currentPassword),
      loginRow.lg_password
    );

    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: "Current password is incorrect",
      });
    }

    const newHashedPassword = await bcrypt.hash(String(newPassword), 10);

    loginRow.lg_password = newHashedPassword;
    await loginRow.save();

    const p = loginRow.personal || {};

    await sendNotification(
      p.pr_emp_id,
      "Your password has been changed successfully.",
      `${p.pr_first_name || ""} ${p.pr_last_name || ""}`.trim()
    );

    return res.status(200).json({
      success: true,
      message: "Password changed successfully",
    });
  } catch (error) {
    console.error("Change Password Error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};

/* ============================================================
   GET ALL EMPLOYEES
============================================================ */

const getAllEmployees = async (req, res) => {
  try {
    const rows = await Personal.findAll();

    return res.status(200).json(rows);
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      message: "Internal Server Error",
    });
  }
};

/* ============================================================
   STATUS PARSER
============================================================ */

const parseStatus = (value) => {
  if (value === undefined || value === "") return undefined;

  const v = String(value).trim().toLowerCase();

  if (["true", "1", "active"].includes(v)) return true;
  if (["false", "0", "inactive"].includes(v)) return false;

  return undefined;
};

/* ============================================================
   GET ALL EMPLOYEES PAGINATED
============================================================ */

const getAllEmployeesPaginated = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.max(parseInt(req.query.limit) || 10, 1);
    const offset = (page - 1) * limit;

    const { search = "", department, designation, status } = req.query;

    const { EmployeeShiftRoster, ShiftMaster } = db;

    const searchValue = String(search).trim();
    const statusFilter = parseStatus(status);

    const toDateStr = (v) => (v ? String(v).slice(0, 10) : null);

    const getLocalToday = () => {
      const d = new Date();

      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
        2,
        "0"
      )}-${String(d.getDate()).padStart(2, "0")}`;
    };

    // ============================================================
    // PERSONAL FILTER
    // ============================================================

    const personalWhere = {};

    if (searchValue) {
      personalWhere[Op.or] = [
        { pr_first_name: { [Op.iLike]: `%${searchValue}%` } },
        { pr_last_name: { [Op.iLike]: `%${searchValue}%` } },
        { pr_email: { [Op.iLike]: `%${searchValue}%` } },
      ];
    }

    // ============================================================
    // SUMMARY SEARCH FILTER
    // ============================================================

    const summaryPersonalWhere = {};

    if (searchValue) {
      summaryPersonalWhere[Op.or] = [
        { pr_first_name: { [Op.iLike]: `%${searchValue}%` } },
        { pr_last_name: { [Op.iLike]: `%${searchValue}%` } },
        { pr_email: { [Op.iLike]: `%${searchValue}%` } },
      ];
    }

    // ============================================================
    // ORGANIZATION FILTER
    // ============================================================

    const orgWhere = {};

    if (department !== undefined && department !== "") {
      orgWhere.or_department_id = department;
    }

    if (designation !== undefined && designation !== "") {
      orgWhere.or_designation_id = designation;
    }

    if (statusFilter !== undefined) {
      orgWhere.or_is_active = statusFilter;
    }

    if (searchValue) {
      orgWhere[Op.or] = [
        { or_emp_id: { [Op.iLike]: `%${searchValue}%` } },
        { or_organization_email: { [Op.iLike]: `%${searchValue}%` } },
      ];
    }

    const hasOrgFilter = Object.keys(orgWhere).length > 0;

    // ============================================================
    // TOTAL EMPLOYEES
    // ============================================================

    const total = await Personal.count({
      where: personalWhere,
      include: [
        {
          model: Organizations,
          as: "organizations",
          required: hasOrgFilter,
          where: hasOrgFilter ? orgWhere : undefined,
        },
      ],
      distinct: true,
      col: "pr_id",
    });

    // ============================================================
    // ACTIVE / INACTIVE SUMMARY
    // ============================================================

    const allActive = await Organizations.count({
      where: {
        ...summaryPersonalWhere,
        or_is_active: true,
      },
      distinct: true,
      col: "pr_id",
    });

    const allInactive = await Organizations.count({
      where: {
        ...summaryPersonalWhere,
        or_is_active: false,
      },
      distinct: true,
      col: "pr_id",
    });

    // ============================================================
    // NEW JOINERS
    // ============================================================

    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

    const newJoiners = await Personal.count({
      where: personalWhere,
      include: [
        {
          model: Organizations,
          as: "organizations",
          required: true,
          where: {
            ...orgWhere,
            or_is_active: true,
            or_joining_date: {
              [Op.ne]: null,
              [Op.lte]: new Date(),
              [Op.gte]: sixMonthsAgo,
            },
          },
        },
      ],
      distinct: true,
      col: "pr_id",
    });

    // ============================================================
    // STEP 1: FETCH UNIQUE PAGINATED EMPLOYEE IDS
    //
    // NOTE: the table alias in the generated SQL is lowercase
    // ("personal"), so col() must use "personal.pr_id". Using
    // "Personal.pr_id" causes: missing FROM-clause entry for
    // table "Personal".
    // ============================================================

    const employeeIdRows = await Personal.findAll({
      attributes: ["pr_id"],

      where: personalWhere,

      include: [
        {
          model: Organizations,
          as: "organizations",
          required: hasOrgFilter,
          attributes: [],
          where: hasOrgFilter ? orgWhere : undefined,
        },
      ],

      group: [col("personal.pr_id")],

      order: [
        [
          literal(`
            MIN(
              CASE
                WHEN "organizations"."or_is_active" = true
                THEN 0
                ELSE 1
              END
            )
          `),
          "ASC",
        ],
        [
          // Safe cast: non-numeric employee IDs (e.g. "EMP001") become NULL
          // instead of throwing "invalid input syntax for type bigint".
          literal(`
            MIN(
              CASE
                WHEN "organizations"."or_emp_id" ~ '^[0-9]+$'
                THEN "organizations"."or_emp_id"::BIGINT
              END
            )
          `),
          "ASC NULLS LAST",
        ],
        [col("personal.pr_id"), "ASC"],
      ],

      limit,
      offset,
      subQuery: false,

      raw: true,
    });

    const employeeIds = employeeIdRows.map((row) => row.pr_id);

    // ============================================================
    // STEP 2: FETCH COMPLETE EMPLOYEE RECORDS
    // ============================================================

    let employees = [];

    if (employeeIds.length > 0) {
      employees = await Personal.findAll({
        where: {
          pr_id: {
            [Op.in]: employeeIds,
          },
        },

        include: [
          {
            model: Organizations,
            as: "organizations",
            required: hasOrgFilter,
            where: hasOrgFilter ? orgWhere : undefined,
          },
          {
            model: UserRoleRelation,
            as: "userRoles",
            required: false,
            include: [
              {
                model: UsrRoleMaster,
                as: "role",
                required: false,
                attributes: ["rm_role_id", "rm_role_name"],
              },
            ],
          },
          {
            // Only lg_id is needed; the password hash is never loaded.
            model: Login,
            as: "login",
            required: false,
            attributes: ["lg_id", "pr_id"],
          },
          {
            model: UserImage,
            as: "userImages",
            required: false,
            separate: true,
            limit: 1,
            order: [["ui_id", "DESC"]],
            attributes: ["ui_id", "ui_imagepath"],
          },
        ],
      });

      // ============================================================
      // STEP 3: PRESERVE ORIGINAL EMPLOYEE ORDER
      // ============================================================

      const employeeOrder = new Map(
        employeeIds.map((id, index) => [String(id), index])
      );

      employees.sort(
        (a, b) =>
          employeeOrder.get(String(a.pr_id)) -
          employeeOrder.get(String(b.pr_id))
      );
    }

    // ============================================================
    // STEP 4: FETCH CURRENT SHIFT
    // ============================================================

    const fetchedEmployeeIds = employees.map((p) => p.pr_id);

    const today = getLocalToday();

    const currentRosterByPr = {};
    const shiftById = {};

    if (fetchedEmployeeIds.length > 0) {
      const rosters = await EmployeeShiftRoster.findAll({
        where: {
          Esr_pr_id: {
            [Op.in]: fetchedEmployeeIds,
          },
          Esr_IsActive: true,
        },
        order: [["Esr_roster_id", "DESC"]],
        raw: true,
      });

      const shiftIds = [...new Set(rosters.map((r) => r.Esr_shift_id))];

      if (shiftIds.length > 0) {
        const shifts = await ShiftMaster.findAll({
          where: {
            Sm_shift_id: {
              [Op.in]: shiftIds,
            },
          },
          raw: true,
        });

        shifts.forEach((s) => {
          shiftById[s.Sm_shift_id] = s;
        });
      }

  rosters.forEach((r) => {
        const from = toDateStr(r.Esr_from_date);
        const to = toDateStr(r.Esr_to_date);

        const coversToday = from && from <= today && (!to || to >= today);

        if (coversToday && !currentRosterByPr[r.Esr_pr_id]) {
          currentRosterByPr[r.Esr_pr_id] = r;
        }
      });
    
    }

    // ============================================================
    // STEP 5: FORMAT EMPLOYEES
    // ============================================================

    const rows = employees.map((p) => {
      const org = p.organizations
        ? Array.isArray(p.organizations)
          ? p.organizations[0]
          : p.organizations
        : null;

      const loginRow = p.login;

      const img =
        p.userImages && p.userImages.length > 0 ? p.userImages[0] : null;

      const roster = currentRosterByPr[p.pr_id] || null;

      const shift = roster ? shiftById[roster.Esr_shift_id] || null : null;

      return {
        id: p.pr_id,

        personal: {
          pr_id: p.pr_id,
          email: p.pr_email,
          first_name: p.pr_first_name,
          last_name: p.pr_last_name,

          full_name: `${p.pr_first_name || ""} ${p.pr_last_name || ""}`.trim(),

          dob: p.pr_dob ? String(p.pr_dob).slice(0, 10) : null,

          gender_id: p.pr_gender_id,
          blood_group_id: p.pr_blood_group_id,
          marital_status_id: p.pr_marital_status_id,
          nationality_id: p.pr_nationality_id,
          profile_image: p.pr_profile_image,
          is_active: p.pr_is_active,
          created_at: p.pr_created_at,
          updated_at: p.pr_updated_at,
          created_by: p.pr_created_by,
          updated_by: p.pr_updated_by,
        },

        organization: org
          ? {
              or_id: org.or_id,
              pr_id: org.pr_id,
              organization_name: org.or_organization_name,
              organization_location: org.or_organization_location,
              employee_id: org.or_emp_id,
              is_active: org.or_is_active,
              employee_type_id: org.or_employee_type_id,
              reporting_location_id: org.or_reporting_location_id,
              organization_email: org.or_organization_email,
              official_email: org.or_official_email,
              official_contact: org.or_official_contact,
              reporting_to_id: org.or_reporting_to_id,
              department_id: org.or_department_id,
              designation_id: org.or_designation_id,
              joining_date: toDateStr(org.or_joining_date),
              leaving_date: toDateStr(org.or_leaving_date),
              created_at: org.or_created_at,
              updated_at: org.or_updated_at,
              created_by: org.or_created_by,
              updated_by: org.or_updated_by,
            }
          : null,

        shift: roster
          ? {
              roster_id: roster.Esr_roster_id,
              shift_id: roster.Esr_shift_id,
              shift_name: shift ? shift.Sm_shift_name : null,
              expected_hrs: shift ? shift. Sm_expected_hours : null,
              assignment_type: roster.Esr_assignment_type,
              from_date: toDateStr(roster.Esr_from_date),
              to_date: toDateStr(roster.Esr_to_date),
            }
          : null,

        roles: (p.userRoles || [])
          .map((r) =>
            r.role
              ? {
                  role_id: r.role.rm_role_id,
                  role_name: r.role.rm_role_name,
                }
              : null
          )
          .filter(Boolean),

        login: loginRow
          ? {
              login_id: loginRow.lg_id,
              // A login row exists, so a password has been set up.
              has_password: true,
            }
          : null,

        user_image: img
          ? {
              image_id: img.ui_id,
              image_path: img.ui_imagepath,
            }
          : null,
      };
    });

    // ============================================================
    // PAGINATION
    // ============================================================

    const totalPages = Math.ceil(total / limit);

    // ============================================================
    // RESPONSE
    // ============================================================

    return res.status(200).json({
      success: true,

      summary: {
        totalEmployees: total,
        activeEmployees: allActive,
        inactiveEmployees: allInactive,
        newJoiners,
      },

      pagination: {
        currentPage: page,
        limit,
        totalRecords: total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },

      filters: {
        search: searchValue || null,

        department:
          department !== undefined && department !== "" ? department : null,

        designation:
          designation !== undefined && designation !== "" ? designation : null,

        status: statusFilter === undefined ? null : statusFilter,
      },

      employees: rows,
    });
  } catch (error) {
    console.error("Get Employees Error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
      error: error.message,
    });
  }
};

/* ============================================================
   GET COUNTS
============================================================ */

const getCountOfEmployees = async (req, res) => {
  try {
    const totalEmployees = await Personal.count();

    const totalActiveEmployees = await Personal.count({
      where: { pr_is_active: true },
    });

    const totalInactiveEmployees = await Personal.count({
      where: { pr_is_active: false },
    });

    const currentYear = new Date().getFullYear();

    const totalNewJoiners = await Organizations.count({
      where: literal(
        `EXTRACT(YEAR FROM "organizations"."or_joining_date") = ${currentYear}`
      ),
    });

    return res.status(200).json({
      totalEmployees,
      totalActiveEmployees,
      totalInactiveEmployees,
      totalNewJoiners,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      message: "Internal Server Error",
    });
  }
};

/* ============================================================
   UPDATE USER ACTIVE / INACTIVE
============================================================ */

const updateUserActiveOrInActiveStatus = async (req, res) => {
  try {
    const { id } = req.params;

    if (!id || isNaN(id)) {
      return errorResponse(res, 400, "Valid User ID is required", null);
    }

    const existing = await Organizations.findOne({
      where: { pr_id: id },
    });

    if (!existing) {
      return errorResponse(res, 404, "User not found", null);
    }

    const { IsActive } = req.body;

    if (typeof IsActive !== "boolean") {
      return errorResponse(res, 400, "IsActive must be true or false", null);
    }

    const updatedBy = req.user?.id || null;

    existing.or_is_active = IsActive;
    existing.or_updated_by = updatedBy;
    existing.or_updated_at = new Date();

    await existing.save();

    return successResponse(
      res,
      200,
      `User ${IsActive ? "activated" : "deactivated"} successfully`,
      existing.toJSON()
    );
  } catch (error) {
    return handleDbError(res, error, "Failed to update user status");
  }
};

/* ============================================================
   GET EMPLOYEES WITH ROLES
   ONLY ACTIVE ORGANIZATIONS

   Optional query param: ?search=<text>
   (matches first name, last name or personal email)
============================================================ */

const getEmployeesWithRoles = async (req, res) => {
  try {
    const searchValue = String(req.query.search || "").trim();

    const personalWhere = {};

    if (searchValue) {
      personalWhere[Op.or] = [
        { pr_first_name: { [Op.iLike]: `%${searchValue}%` } },
        { pr_last_name: { [Op.iLike]: `%${searchValue}%` } },
        { pr_email: { [Op.iLike]: `%${searchValue}%` } },
      ];
    }

    const employees = await Personal.findAll({
      where: personalWhere,

      include: [
        {
          model: Organizations,
          as: "organizations",
          required: true,

          // Only active organization employees
          where: {
            or_is_active: true,
          },

          attributes: [
            "or_emp_id",
            "or_official_email",
            "or_department_id",
            "or_designation_id",
            "or_is_active",
          ],
        },

        {
          model: UserRoleRelation,
          as: "userRoles",
          required: false,

          include: [
            {
              model: UsrRoleMaster,
              as: "role",
              required: false,

              // rm_is_active removed because it does not
              // exist in the current database table.
              attributes: ["rm_role_id", "rm_role_name"],
            },
          ],
        },
      ],

      order: [
        [
          literal(`
            CASE
              WHEN "organizations"."or_is_active" = true THEN 0
              ELSE 1
            END
          `),
          "ASC",
        ],
        [
          literal(`
            CASE
              WHEN "organizations"."or_emp_id" ~ '^[0-9]+$'
              THEN "organizations"."or_emp_id"::BIGINT
            END
          `),
          "ASC NULLS LAST",
        ],
        ["pr_id", "ASC"],
      ],
    });

    const result = employees.map((emp) => {
      const org = Array.isArray(emp.organizations)
        ? emp.organizations[0]
        : emp.organizations;

      return {
        pr_id: emp.pr_id,

        employee_code: org?.or_emp_id || null,

        employee_name: `${emp.pr_first_name || ""} ${
          emp.pr_last_name || ""
        }`.trim(),

        email: emp.pr_email,

        official_email: org?.or_official_email || null,

        department_id: org?.or_department_id || null,

        designation_id: org?.or_designation_id || null,

        is_active: org?.or_is_active ?? false,

        roles: (emp.userRoles || [])
          .filter((r) => r.role)
          .map((r) => ({
            role_id: r.role.rm_role_id,
            role_name: r.role.rm_role_name,
          })),
      };
    });

    return res.status(200).json({
      success: true,
      total_employees: result.length,
      employees: result,
    });
  } catch (error) {
    console.error("Get Employees With Roles:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch employees with roles",
      error: error.message,
    });
  }
};

/* ============================================================
   GET ALL ROLES
============================================================ */

const getAllActiveRoles = async (req, res) => {
  try {
    const roles = await UsrRoleMaster.findAll({
      attributes: ["rm_role_id", "rm_role_name"],

      order: [["rm_role_name", "ASC"]],
    });

    return res.status(200).json({
      success: true,
      total_roles: roles.length,

      roles: roles.map((role) => ({
        role_id: role.rm_role_id,
        role_name: role.rm_role_name,
      })),
    });
  } catch (error) {
    console.error("Get Roles:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch roles",
      error: error.message,
    });
  }
};

/* ============================================================
   ASSIGN MULTIPLE ROLES TO EMPLOYEE

   - Only active organization employees allowed.
   - Existing roles are replaced.
   - Duplicate role IDs are removed.
   - Empty role_ids removes all assigned roles.
   - Automatically fixes PostgreSQL auto-increment sequence.
============================================================ */


const assignEmployeeRoles = async (req, res) => {
  const transaction = await db.sequelize.transaction();
console.log('--------------------------');
  try {
    const employeeId = Number(req.params.pr_id);
    const { role_ids } = req.body;

    // GET LOGGED-IN USER ID
    const updatedBy = Number(req.user?.id);

    if (!Number.isInteger(updatedBy) || updatedBy <= 0) {
      await transaction.rollback();

      return res.status(401).json({
        success: false,
        message: "Invalid authentication token",
      });
    }

    // VALIDATE EMPLOYEE ID
    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "Valid employee ID is required",
      });
    }

    // VALIDATE ROLE IDS
    if (
      !Array.isArray(role_ids) ||
      role_ids.some(
        (id) => !Number.isInteger(id) || id <= 0
      )
    ) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "role_ids must be an array of valid role IDs",
      });
    }

    // REMOVE DUPLICATE ROLE IDS
    const uniqueRoleIds = [...new Set(role_ids)];

    // CHECK EMPLOYEE AND ACTIVE ORGANIZATION
    const employee = await Personal.findOne({
      where: {
        pr_id: employeeId,
      },
      include: [
        {
          model: Organizations,
          as: "organizations",
          required: true,
          where: {
            or_is_active: true,
          },
          attributes: ["pr_id", "or_is_active"],
        },
      ],
      transaction,
    });

    if (!employee) {
      await transaction.rollback();

      return res.status(404).json({
        success: false,
        message: "Employee not found or organization is inactive",
      });
    }

    // VALIDATE REQUESTED ROLES
    const roles = uniqueRoleIds.length
      ? await UsrRoleMaster.findAll({
          where: {
            rm_role_id: {
              [Op.in]: uniqueRoleIds,
            },
          },
          attributes: ["rm_role_id", "rm_role_name"],
          transaction,
        })
      : [];

    if (roles.length !== uniqueRoleIds.length) {
      await transaction.rollback();

      return res.status(400).json({
        success: false,
        message: "One or more role IDs are invalid",
      });
    }

    // ==================================================
    // 1. GET EXISTING ROLE ASSIGNMENTS
    // ==================================================
    const existingAssignments = await UserRoleRelation.findAll({
      where: {
        pr_id: employeeId,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    const existingRoleIds = [
      ...new Set(
        existingAssignments.map((item) => Number(item.rl_role_id))
      ),
    ];

    // ==================================================
    // 2. COMPARE EXISTING AND REQUESTED ROLES
    // ==================================================
    const rolesToAdd = uniqueRoleIds.filter(
      (id) => !existingRoleIds.includes(id)
    );

    const rolesToRemove = existingRoleIds.filter(
      (id) => !uniqueRoleIds.includes(id)
    );

    // ==================================================
    // 3. IF NO CHANGES, RETURN WITHOUT AUDIT LOG
    // ==================================================
    if (rolesToAdd.length === 0 && rolesToRemove.length === 0) {
      await transaction.commit();

      return res.status(200).json({
        success: true,
        message: "Employee roles are already up to date",
        employee_id: employeeId,
        total_roles: roles.length,
        roles: roles.map((role) => ({
          role_id: role.rm_role_id,
          role_name: role.rm_role_name,
        })),
      });
    }

    // ==================================================
    // 4. GET OLD ROLE NAMES
    // ==================================================
    const oldRoles = existingRoleIds.length
      ? await UsrRoleMaster.findAll({
          where: {
            rm_role_id: {
              [Op.in]: existingRoleIds,
            },
          },
          attributes: ["rm_role_name"],
          transaction,
        })
      : [];

    // ==================================================
    // 5. DELETE ONLY REMOVED ROLES
    // Disable audit hooks to prevent separate DELETE logs.
    // ==================================================
    if (rolesToRemove.length > 0) {
      await UserRoleRelation.destroy({
        where: {
          pr_id: employeeId,
          rl_role_id: {
            [Op.in]: rolesToRemove,
          },
        },
        transaction,
        hooks: false,
      });
    }

    // ==================================================
    // 6. INSERT ONLY NEW ROLES
    // Disable audit hooks to prevent separate CREATE logs.
    // ==================================================
    if (rolesToAdd.length > 0) {
      const now = new Date();

      // FIX POSTGRESQL AUTO-INCREMENT SEQUENCE
      await db.sequelize.query(
        `
        SELECT setval(
          pg_get_serial_sequence('"user_role_relation"', 'rl_id'),
          COALESCE(
            (SELECT MAX(rl_id) FROM "user_role_relation"),
            0
          ) + 1,
          false
        );
        `,
        {
          transaction,
        }
      );

      await UserRoleRelation.bulkCreate(
        rolesToAdd.map((roleId) => ({
          pr_id: employeeId,
          rl_role_id: roleId,
          rl_created_by: updatedBy,
          rl_updated_by: updatedBy,
          rl_created_at: now,
          rl_updated_at: now,
        })),
        {
          transaction,
          hooks: false,
        }
      );
    }

    // ==================================================
    // 7. CREATE ONLY ONE AUDIT LOG
    // ==================================================
    const LogUserRoleRelation = logModels.UserRoleRelation;

    await LogUserRoleRelation.create(
      {
        record_id: String(employeeId),
        pr_id: employeeId,
        action: "UPDATE",

        old_data: {
          roles: oldRoles.map((role) => role.rm_role_name),
        },

        new_data: {
          roles: roles.map((role) => role.rm_role_name),
        },

        changed_by: updatedBy,
        changed_at: new Date(),
        api: `${req.method} ${req.originalUrl}`,
      },
      {
        transaction,
      }
    );

    // ==================================================
    // 8. COMMIT TRANSACTION
    // ==================================================
    await transaction.commit();

    return res.status(200).json({
      success: true,
      message: "Employee roles updated successfully",
      employee_id: employeeId,
      total_roles: roles.length,
      roles: roles.map((role) => ({
        role_id: role.rm_role_id,
        role_name: role.rm_role_name,
      })),
    });

  } catch (error) {
    if (!transaction.finished) {
      await transaction.rollback();
    }

    console.error("Assign Employee Roles:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to assign employee roles",
      error: error.message,
    });
  }
};


/* ============================================================
   RESET PASSWORD
============================================================ */

const resetPassword = async (req, res) => {};

/* ============================================================
   EXPORTS
============================================================ */


const getLoginActivityLogs = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 10, 1),
      100
    );

    const offset = (page - 1) * limit;

    const {
      search = "",
      employee_id,
      status,
      from_date,
      to_date,
    } = req.query;

    const conditions = [];
    const replacements = {
      limit,
      offset,
    };

    // Search employee name, email, employee code
    if (String(search).trim()) {
      conditions.push(`
        (
          CONCAT_WS(
            ' ',
            p.pr_first_name,
            p.pr_last_name
          ) ILIKE :search
          OR p.pr_email ILIKE :search
          OR o.or_official_email ILIKE :search
          OR COALESCE(o.or_emp_id, l.employee_code) ILIKE :search
        )
      `);

      replacements.search = `%${String(search).trim()}%`;
    }

    // Employee ID filter
    if (employee_id !== undefined && employee_id !== "") {
      const empId = Number(employee_id);

      if (!Number.isInteger(empId) || empId <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid employee_id",
        });
      }

      conditions.push("l.employee_id = :employee_id");
      replacements.employee_id = empId;
    }

    // Status filter
    if (status) {
      const validStatuses = ["ACTIVE", "LOGGED_OUT"];
      const normalizedStatus = String(status).toUpperCase();

      if (!validStatuses.includes(normalizedStatus)) {
        return res.status(400).json({
          success: false,
          message: "Invalid status. Use ACTIVE or LOGGED_OUT",
        });
      }

      conditions.push("l.status = :status");
      replacements.status = normalizedStatus;
    }

    // Date validation
    const isValidDate = (value) =>
      /^\d{4}-\d{2}-\d{2}$/.test(String(value)) &&
      !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)) &&
      new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;

    if (from_date) {
      if (!isValidDate(from_date)) {
        return res.status(400).json({
          success: false,
          message: "Invalid from_date. Use YYYY-MM-DD",
        });
      }

      conditions.push("l.login_at >= CAST(:from_date AS DATE)");
      replacements.from_date = from_date;
    }

    if (to_date) {
      if (!isValidDate(to_date)) {
        return res.status(400).json({
          success: false,
          message: "Invalid to_date. Use YYYY-MM-DD",
        });
      }

      conditions.push(
        "l.login_at < CAST(:to_date AS DATE) + INTERVAL '1 day'"
      );

      replacements.to_date = to_date;
    }

    if (from_date && to_date && from_date > to_date) {
      return res.status(400).json({
        success: false,
        message: "from_date cannot be greater than to_date",
      });
    }

    const whereClause = conditions.length
      ? `WHERE ${conditions.join(" AND ")}`
      : "";

    // Common employee joins
    const joins = `
      LEFT JOIN personal p
        ON p.pr_id = l.employee_id

      LEFT JOIN LATERAL (
        SELECT
          org.or_emp_id,
          org.or_official_email
        FROM organizations org
        WHERE org.pr_id = l.employee_id
        ORDER BY org.or_id DESC
        LIMIT 1
      ) o ON TRUE
    `;

    // TOTAL RECORD COUNT
    const countQuery = `
      SELECT COUNT(*)::INTEGER AS total
      FROM login_activity_logs l
      ${joins}
      ${whereClause}
    `;

    const countResult = await sequelize.query(countQuery, {
      replacements,
      type: require("sequelize").QueryTypes.SELECT,
    });

    const totalRecords = Number(countResult[0]?.total || 0);

    // PAGINATED DATA
    const dataQuery = `
      SELECT
        l.login_log_id,
        l.employee_id,

        COALESCE(o.or_emp_id, l.employee_code) AS employee_code,

        CONCAT_WS(
          ' ',
          p.pr_first_name,
          p.pr_last_name
        ) AS employee_name,

        p.pr_email AS employee_email,
        o.or_official_email AS official_email,

        l.session_id,

        l.login_at,
        l.logout_at,

        l.login_ip,
        l.logout_ip,

        l.user_agent,
        l.status,

        l.created_at,
        l.updated_at

      FROM login_activity_logs l

      ${joins}

      ${whereClause}

      ORDER BY l.login_at DESC, l.login_log_id DESC

      LIMIT :limit
      OFFSET :offset
    `;

    const logs = await sequelize.query(dataQuery, {
      replacements,
      type: require("sequelize").QueryTypes.SELECT,
    });

    const totalPages = Math.ceil(totalRecords / limit);

    return res.status(200).json({
      success: true,
      message: "Login activity logs fetched successfully",

      summary: {
        total_records: totalRecords,
        active_sessions: null,
        logged_out_sessions: null,
      },

      pagination: {
        current_page: page,
        limit,
        total_records: totalRecords,
        total_pages: totalPages,
        has_next_page: page < totalPages,
        has_previous_page: page > 1,
      },

      filters: {
        search: search || null,
        employee_id: employee_id || null,
        status: status || null,
        from_date: from_date || null,
        to_date: to_date || null,
      },

      logs,
    });

  } catch (error) {
    console.error("Get Login Activity Logs Error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch login activity logs",
      error: error.message,
    });
  }
};


module.exports = {
  updateUserActiveOrInActiveStatus,
  loginController,
  logoutController,
  changeMyPassword,
  getAllEmployees,
  getAllEmployeesPaginated,
  getCountOfEmployees,
  resetPassword,
  getEmployeesWithRoles,
  getAllActiveRoles,
  assignEmployeeRoles,
  getLoginActivityLogs,
};