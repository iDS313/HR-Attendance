const { Op } = require("sequelize");
const db = require("../models");
const { calculate, r2 } = require("../utils/payrollCalc");

const Config = db.EmployeeSalaryConfig;
const Detail = db.EmployeeSalaryConfigDetail;
const Head = db.PayrollHeadMaster;

const userId = (req) => req.user?.id || req.user?.pr_id || null;
const httpError = (status, message) => Object.assign(new Error(message), { status });
const fail = (res, e, fallback) => {
  if (e.status) return res.status(e.status).json({ success: false, message: e.message });
  console.error(e);
  return res.status(500).json({ success: false, message: fallback });
};
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "") && !Number.isNaN(Date.parse(s));
const today = () => new Date().toISOString().slice(0, 10);
const prevDay = (d) => {
  const x = new Date(d + "T00:00:00Z");
  x.setUTCDate(x.getUTCDate() - 1);
  return x.toISOString().slice(0, 10);
};
const has = (v) => v !== undefined && v !== null && v !== "";

/* ---------- build + validate items from request ---------- */
async function buildItems(details, ctcAnnual, transaction) {
  if (!(Number(ctcAnnual) > 0)) throw httpError(400, "CTC (Annual) must be greater than 0");
  if (!Array.isArray(details) || !details.length) throw httpError(400, "Select at least one earning");

  const ids = details.map((d) => Number(d.head_id));
  if (ids.some((i) => !Number.isInteger(i))) throw httpError(400, "Invalid head_id in details");
  if (new Set(ids).size !== ids.length) throw httpError(400, "Same pay head selected twice");

  const heads = await Head.findAll({ where: { ph_id: { [Op.in]: ids }, ph_is_active: true }, transaction });
  if (heads.length !== ids.length) throw httpError(400, "One or more pay heads not found or inactive");

  const items = details.map((d) => {
    const h = heads.find((x) => x.ph_id === Number(d.head_id));
    const calc_type = d.calc_type || h.ph_calc_type;
    const value = has(d.value) ? Number(d.value) : Number(h.ph_value);
    if (!["PERCENTAGE", "FIXED"].includes(calc_type)) throw httpError(400, `Invalid calc type for ${h.ph_name}`);
    if (!Number.isFinite(value) || value < 0) throw httpError(400, `Invalid value for ${h.ph_name}`);
    if (calc_type === "PERCENTAGE" && value > 100) throw httpError(400, `${h.ph_name}: percentage cannot exceed 100`);

    // HR manual adjustment (monthly final amount)
    let override_amount = null;
    if (has(d.override_amount)) {
      override_amount = Number(d.override_amount);
      if (!Number.isFinite(override_amount) || override_amount < 0)
        throw httpError(400, `Invalid override amount for ${h.ph_name}`);
    }

    return {
      head_id: h.ph_id,
      head_code: h.ph_code,
      head_name: h.ph_name,
      head_type: h.ph_type,
      calc_type,
      value,
      based_on: h.ph_based_on, // base always comes from the master
      override_amount,
    };
  });

  if (!items.some((i) => i.head_type === "EARNING")) throw httpError(400, "Select at least one earning");
  const needsBasic = items.some((i) => i.head_type === "DEDUCTION" && i.based_on === "BASIC");
  if (needsBasic && !items.some((i) => i.head_code === "BASIC"))
    throw httpError(400, "Basic Salary must be selected because a selected deduction is based on Basic");

  const result = calculate(Number(ctcAnnual), items);

  if (result.summary.gross_monthly > result.summary.ctc_monthly + 0.01)
    throw httpError(
      400,
      `Total earnings (${result.summary.gross_monthly}) exceed monthly CTC (${result.summary.ctc_monthly})`
    );
  if (result.lines.some((l) => l.head_type === "DEDUCTION" && l.monthly > result.summary.gross_monthly + 0.01))
    throw httpError(400, "A deduction cannot be greater than gross earnings");

  return result;
}

/* ---------- read current config with details ---------- */
function format(cfg) {
  if (!cfg) return null;

  const j = cfg.toJSON();

  const sum = (type) =>
    r2(
      (j.details || [])
        .filter((d) => d.escd_head_type === type)
        .reduce(
          (total, d) => total + Number(d.escd_monthly_amount || 0),
          0
        )
    );

  const gross = sum("EARNING");
  const ded = sum("DEDUCTION");
  const ctcM = Number(j.esc_ctc_monthly) || 0;

  j.summary = {
    gross_monthly: gross,
    total_deduction_monthly: ded,

    // Total deduction percentage against monthly CTC
    deduction_percent_of_ctc: ctcM
      ? r2((ded / ctcM) * 100)
      : 0,

    net_monthly: r2(gross - ded),

    earning_percent_of_ctc: ctcM
      ? r2((gross / ctcM) * 100)
      : 0,

    unallocated_monthly: r2(ctcM - gross),
  };

  return j;
}

async function loadCurrent(prId, transaction) {
  const cfg = await Config.findOne({
    where: { esc_pr_id: prId, esc_is_current: true },
    include: [
      {
        model: Detail,
        as: "details",
        include: [{ model: Head, as: "head", attributes: ["ph_id", "ph_code", "ph_name", "ph_type"] }],
      },
    ],
    order: [[{ model: Detail, as: "details" }, "escd_id", "ASC"]],
    transaction,
  });
  return format(cfg);
}

/* ================= endpoints ================= */

exports.employees = async (req, res) => {
  try {
    const where = { or_is_active: true };
    if (req.query.department_id) where.or_department_id = Number(req.query.department_id);

    const rows = await db.Organizations.findAll({
      where,
      attributes: ["or_id", "pr_id", "or_emp_id", "or_department_id"],
      include: [
        { model: db.Personal, as: "personal", attributes: ["pr_id", "pr_first_name", "pr_last_name"] },
        { model: db.DepartmentMaster, as: "department", attributes: ["DepartmentId", "DepartmentName"] },
      ],
    });

    const data = rows
      .map((r) => ({
        pr_id: r.pr_id,
        emp_id: r.or_emp_id,
        name: `${r.personal?.pr_first_name || ""} ${r.personal?.pr_last_name || ""}`.trim(),
        department_id: r.or_department_id,
        department_name: r.department?.DepartmentName || null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const deptCount = new Set(data.map((d) => d.department_id).filter(Boolean)).size;
    res.json({ success: true, data, total: data.length, department_count: deptCount });
  } catch (e) {
    fail(res, e, "Failed to fetch employees");
  }
};

// GET /api/payroll/salary-config/:prId
exports.getCurrent = async (req, res) => {
  try {
    const prId = Number(req.params.prId);

    if (!Number.isInteger(prId) || prId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Valid employee pr_id is required",
      });
    }

    const data = await loadCurrent(prId);

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Salary configuration not found for this employee",
        data: null,
      });
    }

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (e) {
    fail(res, e, "Failed to fetch salary configuration");
  }
};

exports.history = async (req, res) => {
  try {
    const rows = await Config.findAll({
      where: { esc_pr_id: Number(req.params.prId) },
      order: [["esc_effective_from", "DESC"], ["esc_id", "DESC"]],
    });
    res.json({ success: true, data: rows });
  } catch (e) {
    fail(res, e, "Failed to fetch history");
  }
};

// POST /preview  body: { ctc_annual, details:[{head_id, calc_type?, value?, override_amount?}] }
exports.preview = async (req, res) => {
  try {
    const result = await buildItems(req.body.details, req.body.ctc_annual);
    res.json({ success: true, data: result });
  } catch (e) {
    fail(res, e, "Failed to calculate");
  }
};

// POST /  body: { pr_id, ctc_annual, effective_from?, remarks?, details:[...] }
exports.save = async (req, res) => {
  try {
    const b = req.body;
    const prId = Number(b.pr_id);
    if (!Number.isInteger(prId)) return res.status(400).json({ success: false, message: "pr_id is required" });
    const from = b.effective_from || today();
    if (!isDate(from)) return res.status(400).json({ success: false, message: "effective_from must be YYYY-MM-DD" });
    if (!(await db.Personal.findByPk(prId))) return res.status(404).json({ success: false, message: "Employee not found" });

    await db.sequelize.transaction(async (t) => {
      const { lines, summary } = await buildItems(b.details, b.ctc_annual, t);
      const current = await Config.findOne({
        where: { esc_pr_id: prId, esc_is_current: true },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      let cfg;
      if (current && String(current.esc_effective_from) > from)
        throw httpError(400, `effective_from cannot be before the current configuration (${current.esc_effective_from})`);

      if (current && String(current.esc_effective_from) === from) {
        // same effective date = correction of the current record
        await Detail.destroy({ where: { escd_esc_id: current.esc_id }, transaction: t });
        await current.update(
          {
            esc_ctc_annual: summary.ctc_annual,
            esc_ctc_monthly: summary.ctc_monthly,
            esc_remarks: b.remarks || null,
            esc_updated_by: userId(req),
            esc_updated_at: new Date(),
          },
          { transaction: t }
        );
        cfg = current;
      } else {
        if (current)
          await current.update(
            { esc_is_current: false, esc_effective_to: prevDay(from), esc_updated_by: userId(req), esc_updated_at: new Date() },
            { transaction: t }
          );
        cfg = await Config.create(
          {
            esc_pr_id: prId,
            esc_ctc_annual: summary.ctc_annual,
            esc_ctc_monthly: summary.ctc_monthly,
            esc_effective_from: from,
            esc_is_current: true,
            esc_remarks: b.remarks || null,
            esc_created_by: userId(req),
            esc_created_at: new Date(),
          },
          { transaction: t }
        );
      }

      await Detail.bulkCreate(
        lines.map((l) => ({
          escd_esc_id: cfg.esc_id,
          escd_head_id: l.head_id,
          escd_head_type: l.head_type,
          escd_calc_type: l.calc_type,
          escd_value: l.value,
          escd_based_on: l.based_on,
          escd_calculated_amount: l.calculated,                      // rule result
          escd_override_amount: l.is_overridden ? l.monthly : null,  // HR value
          escd_is_overridden: l.is_overridden,
          escd_monthly_amount: l.monthly,                            // FINAL
          escd_annual_amount: l.annual,
        })),
        { transaction: t }
      );
    });

    const data = await loadCurrent(prId);
    res.status(201).json({ success: true, message: "Salary configuration saved", data });
  } catch (e) {
    fail(res, e, "Failed to save salary configuration");
  }
};