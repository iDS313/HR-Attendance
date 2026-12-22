const express = require("express");
const auth = require("../middlewares/authMiddleware");
const { isAdmin } = require("../middlewares/roleMiddleware");
const { logModels } = require("../auditModels");
const { addNames } = require("../auditNames");
const db = require("../models");

const router = express.Router();

// "2026-12-21 06:55:49.454+00" -> "2026-12-21 12:25:49 +05:30"
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)?$/;

const toIST = (value) => {
  if (value instanceof Date) {
    return (
      value.toLocaleString("sv-SE", {
        timeZone: "Asia/Kolkata",
      }) + " +05:30"
    );
  }

  if (typeof value === "string" && DATE_TIME.test(value)) {
    let text = value.replace(" ", "T");

    if (/[+-]\d{2}$/.test(text)) {
      text += ":00";
    } else if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
      text += "Z";
    }

    return toIST(new Date(text));
  }

  if (Array.isArray(value)) {
    return value.map(toIST);
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, val]) => [key, toIST(val)])
    );
  }

  // Date-only values such as DOB remain unchanged.
  return value;
};

// Check whether a field is an internal database ID.
// Keep emp_id because it is the employee code.
const isInternalId = (key) => {
  const field = key.toLowerCase();

  if (field === "emp_id") {
    return false;
  }

  return (
    field === "id" ||
    field === "record_id" ||
    field.endsWith("_id")
  );
};

// Recursively remove internal IDs from objects and arrays.
const removeIds = (data) => {
  if (Array.isArray(data)) {
    return data.map(removeIds);
  }

  if (!data || typeof data !== "object") {
    return data;
  }

  const result = {};

  for (const [key, value] of Object.entries(data)) {
    if (isInternalId(key)) {
      continue;
    }

    result[key] = removeIds(value);
  }

  return result;
};

// Name and organization details, by pr_id.
const getUsers = async (ids) => {
  if (!ids.length) {
    return {};
  }

  const [people, orgs] = await Promise.all([
    db.Personal.findAll({
      where: { pr_id: ids },
      attributes: [
        "pr_id",
        "pr_first_name",
        "pr_last_name",
        "pr_email",
      ],
    }),

    db.Organizations.findAll({
      where: { pr_id: ids },
      include: [
        {
          model: db.DepartmentMaster,
          as: "department",
        },
        {
          model: db.DesignationMaster,
          as: "designation",
        },
      ],
    }),
  ]);

  const orgById = Object.fromEntries(
    orgs.map((o) => [o.pr_id, o.get({ plain: true })])
  );

  return Object.fromEntries(
    people.map((p) => {
      const org = orgById[p.pr_id];

      return [
        p.pr_id,
        {
          pr_id: p.pr_id,
          name: [p.pr_first_name, p.pr_last_name]
            .filter(Boolean)
            .join(" "),
          email: p.pr_email,
          emp_id: org?.or_emp_id ?? null,
          official_email: org?.or_official_email ?? null,
          organization_email: org?.or_organization_email ?? null,
          department: org?.department ?? null,
          designation: org?.designation ?? null,
        },
      ];
    })
  );
};

// GET /api/audit/Personal?employee_id=25&record_id=9&action=UPDATE&page=1&limit=20
router.get("/:model", auth, isAdmin, async (req, res, next) => {
  try {
    const { model } = req.params;

    if (!Object.hasOwn(logModels, model)) {
      return res.status(404).json({
        success: false,
        message: "Unknown log name",
      });
    }

    const where = {};

    // Filter by employee.
    if (req.query.employee_id) {
      const id = Number(req.query.employee_id);

      if (!Number.isInteger(id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid employee_id",
        });
      }

      where.pr_id = id;
    }

    // Filter by record ID.
    if (req.query.record_id) {
      where.record_id = String(req.query.record_id);
    }

    // Filter by action.
    if (req.query.action) {
      where.action = String(req.query.action).toUpperCase();
    }

    // Pagination.
    const page = Math.max(
      parseInt(req.query.page, 10) || 1,
      1
    );

    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      100
    );

    const { rows, count } = await logModels[model].findAndCountAll({
      where,
      order: [["id", "DESC"]],
      limit,
      offset: (page - 1) * limit,
    });

    // Fetch employee and changed-by user details.
    const userIds = [
      ...new Set(
        rows
          .flatMap((row) => [
            row.changed_by,
            row.pr_id,
          ])
          .filter((id) => id !== null && id !== undefined)
      ),
    ];

    const users = await getUsers(userIds);

    // Replace foreign-key values in old_data/new_data with readable names.
    const logs = await addNames(
      rows.map((row) => row.get({ plain: true }))
    );

    const responseData = logs.map((log) => {
      const owner = users[log.pr_id];
      const changedBy = users[log.changed_by];

      const response = {
        action: log.action,
        old_data: log.old_data,
        new_data: log.new_data,
        changed_at: log.changed_at,
        api: log.api,

        employee: owner
          ? {
              name: owner.name,
              emp_id: owner.emp_id,
              email: owner.email,
              organization_email: owner.organization_email,
              official_email: owner.official_email,
              department: owner.department,
              designation: owner.designation,
            }
          : null,

        changed_by_details: changedBy
          ? {
              name: changedBy.name,
              emp_id: changedBy.emp_id,
              email: changedBy.email,
              organization_email: changedBy.organization_email,
              official_email: changedBy.official_email,
              department: changedBy.department,
              designation: changedBy.designation,
            }
          : null,
      };

      // Remove any remaining internal IDs and convert dates to IST.
      return removeIds(toIST(response));
    });

    return res.json({
      success: true,
      total: count,
      page,
      limit,
      total_pages: Math.ceil(count / limit),
      data: responseData,
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;