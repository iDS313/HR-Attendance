const { Op, fn, col } = require("sequelize");
const db = require("../models");

const Adj = db.SalaryAdjustment;

const CATEGORIES = {
  EARNING: ["BONUS", "INCENTIVE", "ARREAR", "REIMBURSEMENT", "OTHER"],
  DEDUCTION: ["ADVANCE_RECOVERY", "LOAN_EMI", "PENALTY", "OTHER"],
};

const userId = (req) => req.user?.id || req.user?.pr_id || null; // same helper as steps 1-2
const httpError = (status, message) => Object.assign(new Error(message), { status });
const fail = (res, e, fallback) => {
  if (e.status) return res.status(e.status).json({ success: false, message: e.message });
  console.error(e);
  return res.status(500).json({ success: false, message: fallback });
};
const pad2 = (n) => String(n).padStart(2, "0");
const num = (v) => Number(v);

const include = () => [
  { model: db.Personal, as: "employee", attributes: ["pr_id", "pr_first_name", "pr_last_name"] },
  { model: db.PayrollHeadMaster, as: "head", attributes: ["ph_id", "ph_name", "ph_code"], required: false },
];

function shape(row) {
  const j = row.toJSON();
  j.employee_name = `${j.employee?.pr_first_name || ""} ${j.employee?.pr_last_name || ""}`.trim();
  return j;
}

async function validate(b) {
  const year = num(b.sa_year);
  const month = num(b.sa_month);
  const amount = num(b.sa_amount);
  if (!Number.isInteger(num(b.sa_pr_id))) throw httpError(400, "sa_pr_id is required");
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw httpError(400, "Invalid year");
  if (!Number.isInteger(month) || month < 1 || month > 12) throw httpError(400, "Month must be 1-12");
  if (!CATEGORIES[b.sa_type]) throw httpError(400, "Type must be EARNING or DEDUCTION");
  if (!CATEGORIES[b.sa_type].includes(b.sa_category))
    throw httpError(400, `Category for ${b.sa_type} must be one of: ${CATEGORIES[b.sa_type].join(", ")}`);
  if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, "Amount must be greater than 0");
  if (!b.sa_reason || !String(b.sa_reason).trim()) throw httpError(400, "Reason is required");

  if (b.sa_head_id) {
    const head = await db.PayrollHeadMaster.findByPk(b.sa_head_id);
    if (!head) throw httpError(400, "Pay head not found");
    if (head.ph_type !== b.sa_type) throw httpError(400, `Pay head is ${head.ph_type}, adjustment type is ${b.sa_type}`);
  }
}

// GET /api/payroll/adjustments?year=&month=&pr_id=&status=&type=&page=&limit=
exports.list = async (req, res) => {
  try {
    const { year, month, pr_id, status, type } = req.query;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit) || 10, 100);
    const where = {};
    if (year) where.sa_year = Number(year);
    if (month) where.sa_month = Number(month);
    if (pr_id) where.sa_pr_id = Number(pr_id);
    if (status) where.sa_status = String(status).toUpperCase();
    if (type) where.sa_type = String(type).toUpperCase();

    const { rows, count } = await Adj.findAndCountAll({
      where,
      include: include(),
      order: [["sa_id", "DESC"]],
      limit,
      offset: (page - 1) * limit,
      distinct: true,
    });
    res.json({ success: true, data: rows.map(shape), total: count, page, limit });
  } catch (e) {
    fail(res, e, "Failed to fetch adjustments");
  }
};

// GET /api/payroll/adjustments/summary?year=&month=&status=APPROVED
// Per-employee totals - this is what the payroll run will consume
exports.summary = async (req, res) => {
  try {
    const year = Number(req.query.year);
    const month = Number(req.query.month);
    if (!year || !month) return res.status(400).json({ success: false, message: "year and month are required" });
    const status = String(req.query.status || "APPROVED").toUpperCase();

    const rows = await Adj.findAll({
      where: { sa_year: year, sa_month: month, sa_status: status },
      attributes: ["sa_pr_id", "sa_type", [fn("SUM", col("sa_amount")), "total"], [fn("COUNT", col("sa_id")), "count"]],
      group: ["sa_pr_id", "sa_type"],
      raw: true,
    });

    const map = {};
    rows.forEach((r) => {
      const m = (map[r.sa_pr_id] ||= { pr_id: r.sa_pr_id, earning_total: 0, deduction_total: 0, count: 0 });
      if (r.sa_type === "EARNING") m.earning_total = num(r.total);
      else m.deduction_total = num(r.total);
      m.count += num(r.count);
    });
    const data = Object.values(map).map((m) => ({ ...m, net_adjustment: +(m.earning_total - m.deduction_total).toFixed(2) }));

    const pending_count = await Adj.count({ where: { sa_year: year, sa_month: month, sa_status: "PENDING" } });
    res.json({ success: true, data, pending_count });
  } catch (e) {
    fail(res, e, "Failed to fetch summary");
  }
};

// GET /api/payroll/adjustments/:id
exports.getById = async (req, res) => {
  try {
    const row = await Adj.findByPk(req.params.id, { include: include() });
    if (!row) return res.status(404).json({ success: false, message: "Adjustment not found" });
    res.json({ success: true, data: shape(row) });
  } catch (e) {
    fail(res, e, "Failed to fetch adjustment");
  }
};

// POST /api/payroll/adjustments
exports.create = async (req, res) => {
  try {
    const b = req.body;
    await validate(b);
    const emp = await db.Organizations.findOne({ where: { pr_id: num(b.sa_pr_id), or_is_active: true } });
    if (!emp) throw httpError(404, "Active employee not found");

    let id;
    await db.sequelize.transaction(async (t) => {
      const row = await Adj.create(
        {
          sa_pr_id: num(b.sa_pr_id),
          sa_year: num(b.sa_year),
          sa_month: num(b.sa_month),
          sa_head_id: b.sa_head_id || null,
          sa_type: b.sa_type,
          sa_category: b.sa_category,
          sa_amount: num(b.sa_amount),
          // reimbursements are normally not taxable; everything else defaults to taxable
          sa_is_taxable: b.sa_is_taxable !== undefined ? !!b.sa_is_taxable : b.sa_category !== "REIMBURSEMENT",
          sa_reason: String(b.sa_reason).trim(),
          sa_status: "PENDING",
          sa_created_by: userId(req),
          sa_created_at: new Date(),
        },
        { transaction: t }
      );
      await row.update(
        { sa_request_id: `ADJ-${row.sa_year}${pad2(row.sa_month)}-${String(row.sa_id).padStart(5, "0")}` },
        { transaction: t }
      );
      id = row.sa_id;
    });
    const data = await Adj.findByPk(id, { include: include() });
    res.status(201).json({ success: true, message: "Adjustment created", data: shape(data) });
  } catch (e) {
    fail(res, e, "Failed to create adjustment");
  }
};

// PUT /api/payroll/adjustments/:id   (only while PENDING; employee cannot be changed)
exports.update = async (req, res) => {
  try {
    const row = await Adj.findByPk(req.params.id);
    if (!row) throw httpError(404, "Adjustment not found");
    if (row.sa_status !== "PENDING") throw httpError(400, `Only PENDING adjustments can be edited (current: ${row.sa_status})`);

    const merged = { ...row.toJSON(), ...req.body, sa_pr_id: row.sa_pr_id };
    await validate(merged);

    await row.update({
      sa_year: num(merged.sa_year),
      sa_month: num(merged.sa_month),
      sa_head_id: merged.sa_head_id || null,
      sa_type: merged.sa_type,
      sa_category: merged.sa_category,
      sa_amount: num(merged.sa_amount),
      sa_is_taxable: !!merged.sa_is_taxable,
      sa_reason: String(merged.sa_reason).trim(),
      sa_updated_by: userId(req),
      sa_updated_at: new Date(),
    });
    // request id carries year+month, so rebuild it if the period changed
    await row.update({ sa_request_id: `ADJ-${row.sa_year}${pad2(row.sa_month)}-${String(row.sa_id).padStart(5, "0")}` });
    res.json({ success: true, message: "Adjustment updated", data: row });
  } catch (e) {
    fail(res, e, "Failed to update adjustment");
  }
};

async function transition(req, res, allowedFrom, to, { remarksRequired = false } = {}) {
  try {
    const row = await Adj.findByPk(req.params.id);
    if (!row) throw httpError(404, "Adjustment not found");
    if (!allowedFrom.includes(row.sa_status))
      throw httpError(400, `Cannot change ${row.sa_status} adjustment to ${to}`);
    const remarks = req.body?.remarks ? String(req.body.remarks).trim() : null;
    if (remarksRequired && !remarks) throw httpError(400, "Remarks are required");

    const patch = { sa_status: to, sa_action_remarks: remarks, sa_updated_by: userId(req), sa_updated_at: new Date() };
    if (to === "APPROVED") {
      patch.sa_approved_by = userId(req);
      patch.sa_approved_at = new Date();
    }
    await row.update(patch);
    res.json({ success: true, message: `Adjustment ${to.toLowerCase()}`, data: row });
  } catch (e) {
    fail(res, e, "Failed to update status");
  }
}

// PATCH /api/payroll/adjustments/:id/approve   body: { remarks? }
exports.approve = (req, res) => transition(req, res, ["PENDING"], "APPROVED");
// PATCH /api/payroll/adjustments/:id/reject    body: { remarks }  (required)
exports.reject = (req, res) => transition(req, res, ["PENDING"], "REJECTED", { remarksRequired: true });
// PATCH /api/payroll/adjustments/:id/cancel    body: { remarks }  (PENDING or APPROVED, never APPLIED)
exports.cancel = (req, res) => transition(req, res, ["PENDING", "APPROVED"], "CANCELLED", { remarksRequired: true });