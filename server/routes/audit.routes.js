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
    return value.toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" }) + " +05:30";
  }
  if (typeof value === "string" && DATE_TIME.test(value)) {
    let text = value.replace(" ", "T");
    if (/[+-]\d{2}$/.test(text)) text += ":00";                      // +00 -> +00:00
    else if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) text += "Z";       // no zone = UTC
    return toIST(new Date(text));
  }
  if (Array.isArray(value)) return value.map(toIST);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toIST(v)]));
  }
  return value; // date-only values such as DOB stay as they are
};

// Name and organization details, by pr_id
const getUsers = async (ids) => {
  if (!ids.length) return {};

  const [people, orgs] = await Promise.all([
    db.Personal.findAll({
      where: { pr_id: ids }, // array = SQL IN
      attributes: ["pr_id", "pr_first_name", "pr_last_name", "pr_email"],
    }),
    db.Organizations.findAll({
      where: { pr_id: ids },
      include: [
        { model: db.DepartmentMaster, as: "department" },
        { model: db.DesignationMaster, as: "designation" },
      ],
    }),
  ]);

  const orgById = Object.fromEntries(orgs.map((o) => [o.pr_id, o.get({ plain: true })]));

  return Object.fromEntries(people.map((p) => {
    const org = orgById[p.pr_id];
    return [p.pr_id, {
      pr_id: p.pr_id,
      name: [p.pr_first_name, p.pr_last_name].filter(Boolean).join(" "),
      email: p.pr_email,
      emp_id: org?.or_emp_id ?? null,
      official_email: org?.or_official_email ?? null,
      organization_email: org?.or_organization_email ?? null,
      department: org?.department ?? null,
      designation: org?.designation ?? null,
    }];
  }));
};

// GET /api/audit/Personal?employee_id=25&record_id=9&action=UPDATE&page=1&limit=20
router.get("/:model", auth, isAdmin, async (req, res, next) => {
  try {
    const { model } = req.params;
    if (!Object.hasOwn(logModels, model)) {
      return res.status(404).json({ success: false, message: "Unknown log name" });
    }

    const where = {};
    if (req.query.employee_id) {
      const id = Number(req.query.employee_id);
      if (!Number.isInteger(id)) {
        return res.status(400).json({ success: false, message: "Invalid employee_id" });
      }
      where.pr_id = id;
    }

    // logs of one record, e.g. ?record_id=9
    if (req.query.record_id) {
      where.record_id = String(req.query.record_id);
    }

    // optional: ?action=UPDATE (CREATE, UPDATE, ACTIVE, INACTIVE, DELETE)
    if (req.query.action) {
      where.action = String(req.query.action).toUpperCase();
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

    const { rows, count } = await logModels[model].findAndCountAll({
      where,
      order: [["id", "DESC"]],
      limit,
      offset: (page - 1) * limit,
    });

    const users = await getUsers([...new Set(rows.flatMap((r) => [r.changed_by, r.pr_id]).filter(Boolean))]);

    // ids in old_data / new_data are replaced by their names
    const logs = await addNames(rows.map((row) => row.get({ plain: true })));

    res.json({
      success: true,
      total: count,
      page,
      limit,
      total_pages: Math.ceil(count / limit),
      data: logs.map((log) => {
        const owner = users[log.pr_id];

        return toIST({
          ...log,
          employee: owner
            ? {
                pr_id: owner.pr_id,
                name: owner.name,
                emp_id: owner.emp_id,
                organization_email: owner.organization_email,
                official_email: owner.official_email,
              }
            : null,
          changed_by_details: users[log.changed_by] ?? null,
        });
      }),
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;