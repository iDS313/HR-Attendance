const { Op } = require("sequelize");
const { MasterLog } = require("../masterAudit");
const { MASTERS } = require("../auditModels");
const db = require("../models");

const STATUSES = ["Created", "Updated", "Active", "InActive"];
const MODULES = Object.keys(MASTERS).filter(
  (name) => !["UserImage", "HrSupportRequestType"].includes(name)
);

// module -> name column of its table
const NAME_COLUMNS = {
  BankAccountType: "account_type_name",
  BloodGroup: "blood_group_name",
  BranchMaster: "branch_name",
  City: "city_name",
  CompaniesMaster: "cpt_name",
  ContactType: "contact_type_name",
  Country: "country_name",
  DepartmentMaster: "DepartmentName",
  DesignationMaster: "designation_name",
  DocumentType: "document_type_name",
  EmployeeType: "employee_type_name",
  Gender: "gender_name",
  MaritalStatus: "marital_status_name",
  Nationality: "nationality_name",
  State: "state_name",
  VendorMaster: "vendor_name",
};

// { "City:12": "Pune" }
const getRecordNames = async (rows) => {
  const names = {};
  const modules = [...new Set(rows.map((r) => r.module))].filter((m) => NAME_COLUMNS[m]);

  await Promise.all(
    modules.map(async (mod) => {
      const [table, pk] = MASTERS[mod];
      const ids = rows.filter((r) => r.module === mod).map((r) => r.record_id);
      const [found] = await db.sequelize.query(
        `SELECT "${pk}" AS id, "${NAME_COLUMNS[mod]}" AS name
         FROM "${table}" WHERE "${pk}"::text = ANY($1::text[])`,
        { bind: [ids] }
      );
      found.forEach((f) => (names[`${mod}:${f.id}`] = f.name));
    })
  );
  return names;
};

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
const pick = (list, value) => list.find((x) => x.toLowerCase() === String(value).toLowerCase());

// { pr_id: { pr_id, name, emp_id } }
const getUsers = async (ids) => {
  if (!ids.length) return {};

  const [people, orgs] = await Promise.all([
    db.Personal.findAll({
      where: { pr_id: ids },
      attributes: ["pr_id", "pr_first_name", "pr_last_name"],
    }),
    db.Organizations.findAll({
      where: { pr_id: ids },
      attributes: ["pr_id", "or_emp_id"],
    }),
  ]);

  const empIds = Object.fromEntries(orgs.map((o) => [o.pr_id, o.or_emp_id]));

  return Object.fromEntries(
    people.map((p) => [
      p.pr_id,
      {
        pr_id: p.pr_id,
        name: [p.pr_first_name, p.pr_last_name].filter(Boolean).join(" "),
        emp_id: empIds[p.pr_id] ?? null,
      },
    ])
  );
};

/*
  GET /api/master-logs
  All filters are optional:
    page, limit (max 100)
    module, status
    log_serial_id, record_id (part of it is enough)
    changed_by (pr_id)
    from_date, to_date (YYYY-MM-DD, IST, both included)
*/
const getMasterLogs = async (req, res, next) => {
  try {
    const { module: mod, status, log_serial_id, record_id, changed_by, from_date, to_date } = req.query;
    const where = {};

    if (mod) {
      const match = pick(MODULES, mod);
      if (!match) return badRequest(res, `module must be one of: ${MODULES.join(", ")}`);
      where.module = match;
    }
    if (status) {
      const match = pick(STATUSES, status);
      if (!match) return badRequest(res, `status must be one of: ${STATUSES.join(", ")}`);
      where.status = match;
    }
    if (log_serial_id) where.log_serial_id = { [Op.iLike]: `%${String(log_serial_id).trim()}%` };
    if (record_id) where.record_id = { [Op.iLike]: `%${String(record_id).trim()}%` };

    if (changed_by) {
      const id = Number(changed_by);
      if (!Number.isInteger(id)) return badRequest(res, "Invalid changed_by");
      // the actor column depends on the status
      where[Op.or] = [
        { status: "Created", created_by: id },
        { status: { [Op.in]: ["Updated", "Active", "InActive"] }, updated_by: id },
      ];
    }

    const from = from_date ? istDay(String(from_date)) : null;
    const to = to_date ? istDay(String(to_date)) : null;
    if ((from_date && !from) || (to_date && !to)) return badRequest(res, "Dates must be YYYY-MM-DD");
    if (from && to && from > to) return badRequest(res, "from_date is after to_date");
    if (from || to) {
      where.changes_at = {
        ...(from && { [Op.gte]: from }),
        ...(to && { [Op.lt]: new Date(to.getTime() + 24 * 60 * 60 * 1000) }),
      };
    }

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

    const { rows, count } = await MasterLog.findAndCountAll({
      where,
      order: [["log_no", "DESC"]],
      limit,
      offset: (page - 1) * limit,
    });

    const userIds = [
      ...new Set(
        rows.flatMap((r) => [r.created_by, r.updated_by]).filter((id) => id != null)
      ),
    ];
    const users = await getUsers(userIds);

    const names = await getRecordNames(rows);

    return res.json({
      success: true,
      total: count,
      page,
      limit,
      total_pages: Math.ceil(count / limit),
      data: rows.map((log) => {
        const action = log.status === "Created" ? "created" : "updated";
        return {
          log_no: Number(log.log_no),
          log_serial_id: log.log_serial_id,
          module: log.module,
          record_id: log.record_id,
          record_name: names[`${log.module}:${log.record_id}`] ?? null,
          status: log.status,
          [`${action}_by`]: users[log[`${action}_by`]] ?? null,
          [`${action}_at`]: toIST(log[`${action}_at`]),
        };
      }),
    });
  } catch (error) {
    next(error);
  }
};

module.exports = { getMasterLogs };