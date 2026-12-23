const express = require("express");
const { Op } = require("sequelize");
const auth = require("../middlewares/authMiddleware");
const { isAdmin } = require("../middlewares/roleMiddleware");
const { AuditLog, profileOf } = require("../auditModels");
const db = require("../models");

const router = express.Router();
const STATUSES = ["Created", "Updated", "Active", "InActive"];

const toIST = (date) =>
  date ? date.toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" }) + " +05:30" : null;

// "2026-12-23" -> start of that day in IST, or null if invalid
const istDay = (text) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const utc = new Date(`${text}T00:00:00Z`);
  if (isNaN(utc) || utc.toISOString().slice(0, 10) !== text) return null;
  return new Date(`${text}T00:00:00+05:30`);
};

const badRequest = (res, message) => res.status(400).json({ success: false, message });

// { pr_id: { pr_id, name, emp_id, ... } }
const getUsers = async (ids) => {
  if (!ids.length) return {};

  const [people, orgs] = await Promise.all([
    db.Personal.findAll({
      where: { pr_id: ids },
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

  return Object.fromEntries(
    people.map((p) => {
      const org = orgById[p.pr_id];
      return [
        p.pr_id,
        {
          pr_id: p.pr_id,
          name: [p.pr_first_name, p.pr_last_name].filter(Boolean).join(" "),
          emp_id: org?.or_emp_id ?? null,
          email: p.pr_email,
          official_email: org?.or_official_email ?? null,
          department: org?.department?.DepartmentName ?? null,
          designation: org?.designation?.designation_name ?? null,
        },
      ];
    })
  );
};

/*
  GET /api/audit
  All filters are optional:
    page, limit (max 100)
    profile, status, log_serial_id (part of it is enough)
    employee_id (Change Of Emp), changed_by (Change By Emp) - both are pr_id
    from_date, to_date (YYYY-MM-DD, IST, both included)
*/
router.get("/", auth, isAdmin, async (req, res, next) => {
  try {
    const { profile, status, log_serial_id, from_date, to_date } = req.query;
    const where = {};

    if (profile) where.profile = profileOf(String(profile));

    if (status) {
      const match = STATUSES.find((s) => s.toLowerCase() === String(status).toLowerCase());
      if (!match) return badRequest(res, `status must be one of: ${STATUSES.join(", ")}`);
      where.status = match;
    }

    if (log_serial_id) {
      where.log_serial_id = { [Op.iLike]: `%${String(log_serial_id).trim()}%` };
    }

    for (const [param, column] of [
      ["employee_id", "change_of_emp"],
      ["changed_by", "change_by_emp"],
    ]) {
      if (!req.query[param]) continue;
      const id = Number(req.query[param]);
      if (!Number.isInteger(id)) return badRequest(res, `Invalid ${param}`);
      where[column] = id;
    }

    const from = from_date ? istDay(String(from_date)) : null;
    const to = to_date ? istDay(String(to_date)) : null;
    if ((from_date && !from) || (to_date && !to)) {
      return badRequest(res, "Dates must be YYYY-MM-DD");
    }
    if (from && to && from > to) return badRequest(res, "from_date is after to_date");
    if (from || to) {
      where.changes_at = {
        ...(from && { [Op.gte]: from }),
        ...(to && { [Op.lt]: new Date(to.getTime() + 24 * 60 * 60 * 1000) }),
      };
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

    const { rows, count } = await AuditLog.findAndCountAll({
      where,
      order: [["log_no", "DESC"]],
      limit,
      offset: (page - 1) * limit,
    });

    const userIds = [
      ...new Set(
        rows.flatMap((r) => [r.change_of_emp, r.change_by_emp]).filter((id) => id != null)
      ),
    ];
    const users = await getUsers(userIds);

    return res.json({
      success: true,
      total: count,
      page,
      limit,
      total_pages: Math.ceil(count / limit),
      data: rows.map((log) => ({
        log_no: Number(log.log_no),
        log_serial_id: log.log_serial_id,
        status: log.status,
        profile: log.profile,
        change_of_emp: users[log.change_of_emp] ?? null,
        change_by_emp: users[log.change_by_emp] ?? null,
        changes_at: toIST(log.changes_at),
      })),
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;