const { Op } = require("sequelize");
const db = require("../models");

const Config = db.EmployeeSalaryConfiguration;
const Item = db.EmployeeSalaryComponent;
const Master = db.PayrollComponentMaster;
const Type = db.PayrollComponentType;
const Personal = db.Personal;
const Organizations = db.Organizations;
const sequelize = db.sequelize;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const CALC_TYPES = ["FIXED", "PERCENTAGE"];
const CALC_BASES = ["BASIC", "GROSS", "CTC"];
const SUPPORTED_TYPES = ["EARNING", "DEDUCTION"];
const MAX_CTC = 999999999999.99;
const MAX_VALUE = 9999999999.99;

const ENTRY_KEYS = [
  "pcm_id",
  "escd_pcm_id",
  "calculation_type",
  "escd_calculation_type",
  "calculation_base",
  "escd_calculation_base",
  "value",
  "escd_value",
  "override_amount",
  "modified_value",
];

const HARMLESS_KEYS = [
  "escd_id",
  "escd_esc_id",
  "escd_component_type",
  "escd_monthly_amount",
  "escd_annual_amount",
  "escd_created_at",
  "payrollComponent",
  "default_calculation_type",
  "default_calculation_base",
  "default_value",
  "is_overridden",
  "reset_to_default",
];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const up = (v) => String(v).trim().toUpperCase();
const hasVal = (v) => v !== undefined && v !== null && v !== "";

const YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const isValidYmd = (value) => {
  if (typeof value !== "string" || !YMD_REGEX.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

const shiftYmd = (value, days) => {
  const d = new Date(`${value}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const todayIst = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const parseId = (value, name) => {
  const n = parseInt(value, 10);
  if (isNaN(n) || n <= 0) throw new ApiError(400, `Invalid ${name}`);
  return n;
};

const parseUserId = (value, field, required = false) => {
  if (!hasVal(value)) {
    if (required) throw new ApiError(400, `${field} is required`);
    return null;
  }
  const n = parseInt(value, 10);
  if (isNaN(n) || n <= 0) throw new ApiError(400, `${field} must be a valid user id`);
  return n;
};

const employeeInclude = {
  model: Personal,
  as: "employee",
  required: true,
  attributes: ["pr_id", "pr_first_name", "pr_last_name", "pr_email", "pr_is_active"],
};

const componentInclude = {
  model: Master,
  as: "payrollComponent",
  attributes: [
    "pcm_id",
    "pcm_code",
    "pcm_name",
    "pcm_display_order",
    "pcm_calculation_type",
    "pcm_calculation_base",
    "pcm_value",
  ],
};

const sendError = (res, error, fallbackMessage) => {
  if (error instanceof ApiError) {
    return res.status(error.status).json({ success: false, message: error.message });
  }

  console.error(fallbackMessage, error);

  if (error.name === "SequelizeUniqueConstraintError") {
    return res.status(409).json({
      success: false,
      message:
        "Duplicate record: the employee already has a configuration with this effective date or a current configuration, or the component is already added",
    });
  }

  if (error.name === "SequelizeForeignKeyConstraintError") {
    return res.status(400).json({
      success: false,
      message: "Invalid reference: check the user id (created_by / updated_by) and other ids",
    });
  }

  return res.status(500).json({
    success: false,
    message: fallbackMessage,
    error: error.message,
  });
};

const validateAnnualCtc = (value) => {
  if (!hasVal(value) || isNaN(Number(value))) return "esc_annual_ctc must be a number";
  if (Number(value) <= 0) return "esc_annual_ctc must be greater than zero";
  if (Number(value) > MAX_CTC) return "esc_annual_ctc is too large";
  return null;
};

const validateComponent = ({ code, type, calcType, base, value }) => {
  if (!CALC_TYPES.includes(calcType)) return "calculation_type must be FIXED or PERCENTAGE";
  if (!hasVal(value) || isNaN(Number(value))) return "value must be a number";
  if (Number(value) < 0) return "value cannot be negative";
  if (Number(value) > MAX_VALUE) return "value is too large";

  if (calcType === "FIXED") {
    if (base) return "calculation_base must be empty for FIXED";
  } else {
    if (!base) return "calculation_base is required for PERCENTAGE";
    if (!CALC_BASES.includes(base)) return "calculation_base must be BASIC, GROSS or CTC";
    if (Number(value) > 100) return "value must be between 0 and 100 for PERCENTAGE";
    if (base === code) return "a component cannot be a percentage of itself";
    if (type === "EARNING" && base === "GROSS") {
      return "an earning cannot be calculated on GROSS (it would be circular)";
    }
  }

  if (code === "BASIC" && type === "EARNING" && !(calcType === "FIXED" || base === "CTC")) {
    return "BASIC must be FIXED or a percentage of CTC";
  }

  return null;
};

const withHint = (error) =>
  error.includes("between 0 and 100")
    ? `${error}. To set a fixed amount send override_amount`
    : error;

/*
 * THE RULE (used by create, update, add components, single update and preview)
 *
 * 1. override_amount sent   -> FIXED with that amount (percentage is ignored)
 * 2. calculation type FIXED -> value taken as-is
 * 3. calculation type PERCENTAGE -> percentage of the base (CTC / BASIC / GROSS)
 *    safety net: a percentage can never be above 100, so a value above 100
 *    on a percentage component is taken as a modified fixed amount
 *
 * input    : { calculation_type, calculation_base, value, override_amount }
 * defaults : { calcType, base, value, masterBase }  (master values, or saved values)
 */
const decideCalculation = (input, defaults) => {
  // Rule 1: an override always wins and becomes a FIXED amount.
  if (hasVal(input.override_amount)) {
    const overrideAmount = Number(input.override_amount);

    if (isNaN(overrideAmount)) {
      throw new ApiError(400, "override_amount must be a number");
    }
    if (overrideAmount < 0) {
      throw new ApiError(400, "override_amount cannot be negative");
    }

    return {
      calcType: "FIXED",
      base: null,
      value: overrideAmount,
      note: null,
    };
  }

  const calcType = hasVal(input.calculation_type)
    ? up(input.calculation_type)
    : defaults.calcType;

  const rawValue = hasVal(input.value) ? input.value : defaults.value;

  // Rule 2
  if (calcType === "FIXED") {
    return { calcType: "FIXED", base: null, value: rawValue, note: null };
  }

  // Rule 3
  if (calcType === "PERCENTAGE") {
    if (hasVal(input.value) && !isNaN(Number(input.value)) && Number(input.value) > 100) {
      return {
        calcType: "FIXED",
        base: null,
        value: input.value,
        note: `value ${Number(input.value)} is above 100, so it was taken as a fixed monthly amount instead of a percentage`,
      };
    }

    const base = hasVal(input.calculation_base)
      ? up(input.calculation_base)
      : defaults.base || defaults.masterBase || null;

    return { calcType: "PERCENTAGE", base, value: rawValue, note: null };
  }

  return { calcType, base: null, value: rawValue, note: null };
};

const calculate = (items, monthlyCtc) => {
  const monthly = new Map();
  const ctc = Number(monthlyCtc);
  const pct = (item, baseAmount) => round2((baseAmount * item.value) / 100);

  items.forEach((i) => {
    if (i.calcType === "FIXED") monthly.set(i.id, round2(i.value));
  });

  items.forEach((i) => {
    if (i.calcType === "PERCENTAGE" && i.base === "CTC") monthly.set(i.id, pct(i, ctc));
  });

  if (items.some((i) => i.calcType === "PERCENTAGE" && i.base === "BASIC")) {
    const basic = items.find((i) => i.code === "BASIC" && i.type === "EARNING");
    if (!basic || monthly.get(basic.id) === undefined) {
      throw new ApiError(
        400,
        "A BASIC earning component is required because other components are calculated as a percentage of BASIC"
      );
    }
    const basicAmount = monthly.get(basic.id);
    items.forEach((i) => {
      if (i.calcType === "PERCENTAGE" && i.base === "BASIC") {
        monthly.set(i.id, pct(i, basicAmount));
      }
    });
  }

  const earningsTotal = round2(
    items
      .filter((i) => i.type === "EARNING")
      .reduce((sum, i) => sum + (monthly.get(i.id) || 0), 0)
  );

  items.forEach((i) => {
    if (i.calcType === "PERCENTAGE" && i.base === "GROSS") {
      monthly.set(i.id, pct(i, earningsTotal));
    }
  });

  return { monthly, earningsTotal };
};

const buildSummary = (config, rows) => {
  const ctc = Number(config.esc_monthly_ctc);
  let earnings = 0;
  let deductions = 0;

  rows.forEach((r) => {
    const amount = Number(r.escd_monthly_amount) || 0;
    if (r.escd_component_type === "EARNING") earnings += amount;
    else if (r.escd_component_type === "DEDUCTION") deductions += amount;
  });

  earnings = round2(earnings);
  deductions = round2(deductions);

  return {
    component_count: rows.length,
    annual_ctc: Number(config.esc_annual_ctc),
    monthly_ctc: ctc,
    earnings_total_monthly: earnings,
    earnings_total_annual: round2(earnings * 12),
    deductions_total_monthly: deductions,
    deductions_total_annual: round2(deductions * 12),
    gross_salary_monthly: earnings,
    net_salary_monthly: round2(earnings - deductions),
    unallocated_ctc_monthly: round2(ctc - earnings),
    is_balanced: Math.abs(ctc - earnings) < 0.01,
  };
};

const getSummary = async (escId, transaction) => {
  const config = await Config.findByPk(escId, { transaction });
  if (!config) throw new ApiError(404, "Salary configuration not found");

  const rows = await Item.findAll({
    where: { escd_esc_id: escId },
    attributes: ["escd_component_type", "escd_monthly_amount"],
    raw: true,
    transaction,
  });

  return buildSummary(config, rows);
};

const recalculate = async (escId, transaction, { requireBalanced = false } = {}) => {
  const config = await Config.findByPk(escId, { transaction });
  if (!config) throw new ApiError(404, "Salary configuration not found");

  const rows = await Item.findAll({
    where: { escd_esc_id: escId },
    include: [{ model: Master, as: "payrollComponent", attributes: ["pcm_code"] }],
    order: [["escd_id", "ASC"]],
    transaction,
  });

  const items = rows.map((r) => {
    if (!r.payrollComponent) {
      throw new ApiError(
        400,
        `Payroll component master not found for pcm_id: ${r.escd_pcm_id}`
      );
    }

    return {
      id: r.escd_id,
      code: r.payrollComponent.pcm_code,
      type: r.escd_component_type,
      calcType: r.escd_calculation_type,
      base: r.escd_calculation_base,
      value: Number(r.escd_value),
    };
  });

  const { monthly, earningsTotal } = calculate(items, config.esc_monthly_ctc);

  if (earningsTotal > Number(config.esc_monthly_ctc) + 0.005) {
    throw new ApiError(
      400,
      `Total monthly earnings (${earningsTotal}) exceed the monthly CTC (${Number(
        config.esc_monthly_ctc
      )})`
    );
  }

  for (const row of rows) {
    const m = monthly.get(row.escd_id) || 0;
    await row.update(
      { escd_monthly_amount: m, escd_annual_amount: round2(m * 12) },
      { transaction }
    );
  }

  const summary = await getSummary(escId, transaction);

  if (requireBalanced && rows.length > 0 && !summary.is_balanced) {
    throw new ApiError(
      400,
      `Salary is not balanced: earnings ${summary.earnings_total_monthly} vs monthly CTC ${summary.monthly_ctc} (unallocated ${summary.unallocated_ctc_monthly})`
    );
  }

  return summary;
};

const normalizeEntry = (entry) => {
  if (!entry || typeof entry !== "object") {
    throw new ApiError(400, "Each component must be an object");
  }

  const pick = (...keys) => {
    for (const key of keys) {
      if (hasVal(entry[key])) return entry[key];
    }
    return undefined;
  };

  return {
    pcm_id: pick("pcm_id", "escd_pcm_id"),
    calculation_type: pick("calculation_type", "escd_calculation_type"),
    calculation_base: pick("calculation_base", "escd_calculation_base"),
    value: pick("value", "escd_value"),
    override_amount: pick("override_amount", "modified_value"),
  };
};

const normalizeEntries = (list, allowEmpty = false) => {
  if (!Array.isArray(list)) throw new ApiError(400, "components must be an array");
  if (!allowEmpty && list.length === 0) {
    throw new ApiError(400, "components cannot be empty");
  }
  if (list.length > 50) throw new ApiError(400, "At most 50 components per request");

  const entries = list.map(normalizeEntry);

  const seen = new Set();
  entries.forEach((entry) => {
    const id = parseInt(entry.pcm_id, 10);
    if (isNaN(id)) throw new ApiError(400, "pcm_id is required for every component");
    if (seen.has(id)) throw new ApiError(400, `pcm_id ${id} is repeated in the request`);
    seen.add(id);
  });

  return entries;
};

const findIgnoredKeys = (list) => {
  const warnings = [];

  (Array.isArray(list) ? list : []).forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;
    const ignored = Object.keys(entry).filter(
      (key) => !ENTRY_KEYS.includes(key) && !HARMLESS_KEYS.includes(key)
    );
    if (ignored.length > 0) {
      warnings.push(
        `components[${index}]: ignored unknown field(s): ${ignored.join(", ")}. Use value, calculation_type, calculation_base, override_amount`
      );
    }
  });

  return warnings;
};

const resolveEntry = async (entry, transaction) => {
  const pcmId = parseInt(entry.pcm_id, 10);

  const master = await Master.findByPk(pcmId, {
    include: [{ model: Type, as: "componentType" }],
    transaction,
  });
  if (!master) throw new ApiError(400, `Payroll component ${pcmId} not found`);
  if (!master.pcm_is_active) throw new ApiError(400, `${master.pcm_code} is inactive`);

  const type = master.componentType ? up(master.componentType.pct_name) : "";
  if (!SUPPORTED_TYPES.includes(type)) {
    throw new ApiError(
      400,
      `${master.pcm_code}: only Earning and Deduction components can be added to a salary structure`
    );
  }

  const decision = decideCalculation(entry, {
    calcType: master.pcm_calculation_type,
    base: master.pcm_calculation_base,
    value: master.pcm_value,
    masterBase: master.pcm_calculation_base,
  });

  const error = validateComponent({
    code: master.pcm_code,
    type,
    calcType: decision.calcType,
    base: decision.base,
    value: decision.value,
  });
  if (error) throw new ApiError(400, `${master.pcm_code}: ${withHint(error)}`);

  return {
    pcmId,
    master,
    code: master.pcm_code,
    name: master.pcm_name,
    type,
    calcType: decision.calcType,
    base: decision.base,
    value: Number(decision.value),
    note: decision.note,
  };
};

const insertComponents = async (escId, entries, transaction, notes = []) => {
  for (const entry of entries) {
    const r = await resolveEntry(entry, transaction);

    const exists = await Item.findOne({
      where: { escd_esc_id: escId, escd_pcm_id: r.pcmId },
      transaction,
    });
    if (exists) throw new ApiError(409, `${r.code} is already added to this configuration`);

    await Item.create(
      {
        escd_esc_id: escId,
        escd_pcm_id: r.pcmId,
        escd_component_type: r.type,
        escd_calculation_type: r.calcType,
        escd_calculation_base: r.base,
        escd_value: r.value,
        escd_monthly_amount: 0,
        escd_annual_amount: 0,
      },
      { transaction }
    );

    if (r.note) notes.push(`${r.code}: ${r.note}`);
  }
};

const saveComponents = async (
  escId,
  entries,
  transaction,
  { replace = false, requireBalanced = false, notes = [] } = {}
) => {
  if (replace) {
    await Item.destroy({ where: { escd_esc_id: escId }, transaction });
  }

  if (entries.length > 0) {
    await insertComponents(escId, entries, transaction, notes);
  }

  return recalculate(escId, transaction, { requireBalanced });
};

const toApi = (row) => {
  const r = row.toJSON();
  const m = r.payrollComponent || {};

  const defaultBase = m.pcm_calculation_base || null;
  const currentBase = r.escd_calculation_base || null;

  r.default_calculation_type = m.pcm_calculation_type || null;
  r.default_calculation_base = defaultBase;
  r.default_value = m.pcm_value !== undefined ? Number(m.pcm_value) : null;
  r.is_overridden =
    r.escd_calculation_type !== m.pcm_calculation_type ||
    currentBase !== defaultBase ||
    Number(r.escd_value) !== Number(m.pcm_value);

  return r;
};

const loadFull = async (escId) => {
  const header = await Config.findByPk(escId, { include: [employeeInclude] });
  if (!header) return null;

  const items = await Item.findAll({
    where: { escd_esc_id: escId },
    include: [componentInclude],
    order: [
      [{ model: Master, as: "payrollComponent" }, "pcm_display_order", "ASC"],
      ["escd_id", "ASC"],
    ],
  });

  const summary = await getSummary(escId);

  return { ...header.toJSON(), components: items.map(toApi), summary };
};

const assertCurrent = (config) => {
  if (!config) throw new ApiError(404, "Salary configuration not found");
  if (!config.esc_is_current) {
    throw new ApiError(
      409,
      "Only the current salary configuration can be changed. Create a new configuration for a revision"
    );
  }
};

const lockCurrentConfig = async (escId, transaction) => {
  const config = await Config.findByPk(escId, { transaction, lock: transaction.LOCK.UPDATE });
  assertCurrent(config);
  return config;
};

const touchHeader = (config, updatedBy, transaction) =>
  config.update(
    {
      esc_updated_by: updatedBy !== null ? updatedBy : config.esc_updated_by,
      esc_updated_at: new Date(),
    },
    { transaction }
  );

exports.getAll = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const offset = (page - 1) * limit;

    const allowedSort = [
      "esc_id",
      "esc_emp_id",
      "esc_annual_ctc",
      "esc_effective_from",
      "esc_created_at",
    ];
    const sortBy = allowedSort.includes(req.query.sortBy) ? req.query.sortBy : "esc_id";
    const sortOrder = String(req.query.sortOrder).toUpperCase() === "ASC" ? "ASC" : "DESC";

    const where = {};

    if (req.query.search && req.query.search.trim()) {
      const term = `%${req.query.search.trim()}%`;
      where[Op.or] = [
        { esc_emp_id: { [Op.iLike]: term } },
        { "$employee.pr_first_name$": { [Op.iLike]: term } },
        { "$employee.pr_last_name$": { [Op.iLike]: term } },
      ];
    }

    if (req.query.pr_id && !isNaN(parseInt(req.query.pr_id, 10))) {
      where.esc_pr_id = parseInt(req.query.pr_id, 10);
    }

    if (req.query.is_current === "true" || req.query.is_current === "false") {
      where.esc_is_current = req.query.is_current === "true";
    }

    if (req.query.effective_on) {
      if (!isValidYmd(req.query.effective_on)) {
        return res
          .status(400)
          .json({ success: false, message: "effective_on must be YYYY-MM-DD" });
      }
      where.esc_effective_from = { [Op.lte]: req.query.effective_on };
      where[Op.and] = [
        {
          [Op.or]: [
            { esc_effective_to: null },
            { esc_effective_to: { [Op.gte]: req.query.effective_on } },
          ],
        },
      ];
    }

    const { count, rows } = await Config.findAndCountAll({
      where,
      attributes: {
        include: [
          [
            sequelize.literal(
              `(SELECT COUNT(*)::int
                  FROM employee_salary_component_itd c
                 WHERE c.escd_esc_id = "EmployeeSalaryConfiguration"."esc_id")`
            ),
            "component_count",
          ],
        ],
      },
      include: [employeeInclude],
      limit,
      offset,
      order: [
        [sortBy, sortOrder],
        ["esc_id", "DESC"],
      ],
    });

    return res.status(200).json({
      success: true,
      message: "Salary configurations fetched successfully",
      data: rows,
      pagination: {
        currentPage: page,
        totalItems: count,
        totalPages: Math.max(Math.ceil(count / limit), 1),
        limit,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch salary configurations");
  }
};

exports.getById = async (req, res) => {
  try {
    const data = await loadFull(parseId(req.params.id, "id"));

    if (!data) {
      return res
        .status(404)
        .json({ success: false, message: "Salary configuration not found" });
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    return sendError(res, error, "Failed to fetch salary configuration");
  }
};

exports.getCurrentByEmployee = async (req, res) => {
  try {
    const prId = parseId(req.params.prId, "employee id");

    const header = await Config.findOne({
      where: { esc_pr_id: prId, esc_is_current: true },
      attributes: ["esc_id"],
    });

    if (!header) {
      return res.status(404).json({
        success: false,
        message: "No current salary configuration found for this employee",
      });
    }

    const data = await loadFull(header.esc_id);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return sendError(res, error, "Failed to fetch current salary configuration");
  }
};

exports.preview = async (req, res) => {
  try {
    const ctcError = validateAnnualCtc(req.body.esc_annual_ctc);
    if (ctcError) return res.status(400).json({ success: false, message: ctcError });

    const entries = normalizeEntries(req.body.components);

    const annual = round2(req.body.esc_annual_ctc);
    const monthlyCtc = round2(annual / 12);

    const resolved = [];
    for (const entry of entries) {
      resolved.push(await resolveEntry(entry));
    }

    const items = resolved.map((r, index) => ({
      id: index,
      code: r.code,
      type: r.type,
      calcType: r.calcType,
      base: r.base,
      value: r.value,
    }));

    const { monthly } = calculate(items, monthlyCtc);

    const rows = resolved
      .map((r, index) => {
        const m = monthly.get(index) || 0;
        const defaultBase = r.master.pcm_calculation_base || null;
        return {
          pcm_id: r.pcmId,
          pcm_code: r.code,
          pcm_name: r.name,
          display_order: r.master.pcm_display_order,
          escd_component_type: r.type,
          escd_calculation_type: r.calcType,
          escd_calculation_base: r.base,
          escd_value: r.value,
          default_calculation_type: r.master.pcm_calculation_type,
          default_calculation_base: defaultBase,
          default_value: Number(r.master.pcm_value),
          is_overridden:
            r.calcType !== r.master.pcm_calculation_type ||
            (r.base || null) !== defaultBase ||
            r.value !== Number(r.master.pcm_value),
          escd_monthly_amount: m,
          escd_annual_amount: round2(m * 12),
        };
      })
      .sort((a, b) => a.display_order - b.display_order);

    const summary = buildSummary(
      { esc_annual_ctc: annual, esc_monthly_ctc: monthlyCtc },
      rows
    );

    const warnings = [...findIgnoredKeys(req.body.components)];
    resolved.forEach((r) => {
      if (r.note) warnings.push(`${r.code}: ${r.note}`);
    });

    if (summary.unallocated_ctc_monthly < 0) {
      warnings.push(
        `Earnings exceed the monthly CTC by ${Math.abs(summary.unallocated_ctc_monthly)}. Saving will be rejected`
      );
    } else if (!summary.is_balanced) {
      warnings.push(
        `${summary.unallocated_ctc_monthly} of the monthly CTC is not allocated to any earning`
      );
    }

    return res.status(200).json({
      success: true,
      message: "Salary preview calculated (not saved)",
      data: { components: rows, summary, warnings },
    });
  } catch (error) {
    return sendError(res, error, "Failed to calculate salary preview");
  }
};

exports.create = async (req, res) => {
  try {
    const { esc_pr_id, esc_annual_ctc, esc_effective_from, esc_remarks } = req.body;

    const prId = parseId(esc_pr_id, "esc_pr_id");
    const createdBy = parseUserId(req.body.esc_created_by, "esc_created_by", true);

    const ctcError = validateAnnualCtc(esc_annual_ctc);
    if (ctcError) return res.status(400).json({ success: false, message: ctcError });

    if (!isValidYmd(esc_effective_from)) {
      return res.status(400).json({
        success: false,
        message: "esc_effective_from is required and must be YYYY-MM-DD",
      });
    }

    const entries =
      req.body.components !== undefined ? normalizeEntries(req.body.components, true) : [];
    const warnings = findIgnoredKeys(req.body.components);
    const notes = [];

    const employee = await Personal.findByPk(prId);
    if (!employee) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid esc_pr_id: employee not found" });
    }
    if (employee.pr_is_active === false) {
      return res.status(400).json({ success: false, message: "Employee is inactive" });
    }

    const org = await Organizations.findOne({
      where: { pr_id: prId, or_emp_id: { [Op.ne]: null } },
      order: [["or_id", "DESC"]],
    });
    const empId = org && org.or_emp_id ? String(org.or_emp_id).trim() : "";
    if (!empId) {
      return res.status(400).json({
        success: false,
        message: "Employee has no organization employee id (or_emp_id)",
      });
    }

    const annual = round2(esc_annual_ctc);
    const monthly = round2(annual / 12);

    let createdId;

    await sequelize.transaction(async (t) => {
      const latest = await Config.findOne({
        where: { esc_pr_id: prId },
        order: [["esc_effective_from", "DESC"]],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (latest) {
        if (esc_effective_from <= latest.esc_effective_from) {
          throw new ApiError(
            409,
            `esc_effective_from must be after the latest configuration start date (${latest.esc_effective_from})`
          );
        }

        if (latest.esc_is_current) {
          await latest.update(
            {
              esc_is_current: false,
              esc_effective_to: shiftYmd(esc_effective_from, -1),
              esc_updated_by: createdBy,
              esc_updated_at: new Date(),
            },
            { transaction: t }
          );
        } else if (latest.esc_effective_to && latest.esc_effective_to >= esc_effective_from) {
          throw new ApiError(
            409,
            `esc_effective_from overlaps the previous configuration which ends on ${latest.esc_effective_to}`
          );
        }
      }

      const header = await Config.create(
        {
          esc_emp_id: empId,
          esc_pr_id: prId,
          esc_annual_ctc: annual,
          esc_monthly_ctc: monthly,
          esc_effective_from,
          esc_effective_to: null,
          esc_is_current: true,
          esc_remarks: hasVal(esc_remarks) ? String(esc_remarks).trim() : null,
          esc_created_by: createdBy,
        },
        { transaction: t }
      );

      createdId = header.esc_id;

      if (entries.length > 0) {
        await saveComponents(header.esc_id, entries, t, {
          replace: false,
          requireBalanced: req.body.require_balanced === true,
          notes,
        });
      }
    });

    warnings.push(...notes);

    return res.status(201).json({
      success: true,
      message: "Salary configuration created successfully",
      ...(warnings.length > 0 ? { warnings } : {}),
      data: await loadFull(createdId),
    });
  } catch (error) {
    return sendError(res, error, "Failed to create salary configuration");
  }
};

exports.update = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const { esc_annual_ctc, esc_effective_from, esc_remarks } = req.body;

    if (req.body.esc_pr_id !== undefined) {
      return res
        .status(400)
        .json({ success: false, message: "esc_pr_id cannot be changed" });
    }

    const updatedBy = parseUserId(req.body.esc_updated_by, "esc_updated_by");

    if (esc_annual_ctc !== undefined) {
      const ctcError = validateAnnualCtc(esc_annual_ctc);
      if (ctcError) return res.status(400).json({ success: false, message: ctcError });
    }

    if (esc_effective_from !== undefined && !isValidYmd(esc_effective_from)) {
      return res
        .status(400)
        .json({ success: false, message: "esc_effective_from must be YYYY-MM-DD" });
    }

    const replacing = req.body.components !== undefined;
    const entries = replacing ? normalizeEntries(req.body.components, true) : null;
    const warnings = replacing ? findIgnoredKeys(req.body.components) : [];
    const notes = [];
    const changingCore = esc_annual_ctc !== undefined || esc_effective_from !== undefined;

    await sequelize.transaction(async (t) => {
      const record = await Config.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!record) throw new ApiError(404, "Salary configuration not found");

      if ((changingCore || replacing) && !record.esc_is_current) {
        throw new ApiError(
          409,
          "Only the current configuration can change CTC, effective date or components. Create a new configuration for a salary revision"
        );
      }

      if (esc_annual_ctc !== undefined) {
        const annual = round2(esc_annual_ctc);
        record.esc_annual_ctc = annual;
        record.esc_monthly_ctc = round2(annual / 12);
      }

      if (esc_effective_from !== undefined && esc_effective_from !== record.esc_effective_from) {
        const previous = await Config.findOne({
          where: {
            esc_pr_id: record.esc_pr_id,
            esc_id: { [Op.ne]: record.esc_id },
            esc_effective_from: { [Op.lt]: record.esc_effective_from },
          },
          order: [["esc_effective_from", "DESC"]],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (previous) {
          if (esc_effective_from <= previous.esc_effective_from) {
            throw new ApiError(
              409,
              `esc_effective_from must be after the previous configuration start date (${previous.esc_effective_from})`
            );
          }
          await previous.update(
            {
              esc_effective_to: shiftYmd(esc_effective_from, -1),
              esc_updated_by: updatedBy !== null ? updatedBy : previous.esc_updated_by,
              esc_updated_at: new Date(),
            },
            { transaction: t }
          );
        }

        record.esc_effective_from = esc_effective_from;
      }

      if (esc_remarks !== undefined) {
        record.esc_remarks = hasVal(esc_remarks) ? String(esc_remarks).trim() : null;
      }

      if (updatedBy !== null) record.esc_updated_by = updatedBy;
      record.esc_updated_at = new Date();
      await record.save({ transaction: t });

      const requireBalanced = req.body.require_balanced === true;

      if (replacing) {
        await saveComponents(record.esc_id, entries, t, {
          replace: true,
          requireBalanced,
          notes,
        });
      } else if (esc_annual_ctc !== undefined) {
        await recalculate(record.esc_id, t, { requireBalanced });
      }
    });

    warnings.push(...notes);

    return res.status(200).json({
      success: true,
      message: "Salary configuration updated successfully",
      ...(warnings.length > 0 ? { warnings } : {}),
      data: await loadFull(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to update salary configuration");
  }
};

exports.updateStatus = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const { is_current, effective_to } = req.body;
    const updatedBy = parseUserId(req.body.updated_by, "updated_by");

    if (typeof is_current !== "boolean") {
      return res
        .status(400)
        .json({ success: false, message: "is_current must be true or false" });
    }

    if (hasVal(effective_to) && !isValidYmd(effective_to)) {
      return res
        .status(400)
        .json({ success: false, message: "effective_to must be YYYY-MM-DD" });
    }

    await sequelize.transaction(async (t) => {
      const record = await Config.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!record) throw new ApiError(404, "Salary configuration not found");

      if (record.esc_is_current === is_current) {
        throw new ApiError(
          409,
          `Salary configuration is already ${is_current ? "current" : "not current"}`
        );
      }

      if (is_current === false) {
        const endDate = hasVal(effective_to) ? effective_to : todayIst();

        if (endDate < record.esc_effective_from) {
          throw new ApiError(
            400,
            `effective_to cannot be before effective_from (${record.esc_effective_from})`
          );
        }

        record.esc_is_current = false;
        record.esc_effective_to = endDate;
      } else {
        const latest = await Config.findOne({
          where: { esc_pr_id: record.esc_pr_id },
          order: [["esc_effective_from", "DESC"]],
          transaction: t,
        });

        if (latest.esc_id !== record.esc_id) {
          throw new ApiError(
            409,
            "Only the latest salary configuration of the employee can be made current again"
          );
        }

        const otherCurrent = await Config.findOne({
          where: {
            esc_pr_id: record.esc_pr_id,
            esc_is_current: true,
            esc_id: { [Op.ne]: record.esc_id },
          },
          transaction: t,
        });
        if (otherCurrent) {
          throw new ApiError(409, "Employee already has a current salary configuration");
        }

        record.esc_is_current = true;
        record.esc_effective_to = null;
      }

      if (updatedBy !== null) record.esc_updated_by = updatedBy;
      record.esc_updated_at = new Date();
      await record.save({ transaction: t });
    });

    return res.status(200).json({
      success: true,
      message: `Salary configuration ${is_current ? "set as current" : "ended"} successfully`,
      data: await loadFull(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to update salary configuration status");
  }
};

exports.recalculateConfig = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by");

    await sequelize.transaction(async (t) => {
      const config = await lockCurrentConfig(id, t);
      await recalculate(id, t);
      await touchHeader(config, updatedBy, t);
    });

    return res.status(200).json({
      success: true,
      message: "Salary components recalculated successfully",
      data: await loadFull(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to recalculate salary components");
  }
};

exports.getComponents = async (req, res) => {
  try {
    const escId = parseId(req.params.id, "id");

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const offset = (page - 1) * limit;

    const sortMap = {
      display_order: [{ model: Master, as: "payrollComponent" }, "pcm_display_order"],
      escd_id: ["escd_id"],
      escd_monthly_amount: ["escd_monthly_amount"],
      escd_annual_amount: ["escd_annual_amount"],
    };
    const sortKey = sortMap[req.query.sortBy] ? req.query.sortBy : "display_order";
    const sortOrder = String(req.query.sortOrder).toUpperCase() === "DESC" ? "DESC" : "ASC";

    const where = { escd_esc_id: escId };

    const type = up(req.query.type || "");
    if (SUPPORTED_TYPES.includes(type)) where.escd_component_type = type;

    if (req.query.search && req.query.search.trim()) {
      const term = `%${req.query.search.trim()}%`;
      where[Op.or] = [
        { "$payrollComponent.pcm_code$": { [Op.iLike]: term } },
        { "$payrollComponent.pcm_name$": { [Op.iLike]: term } },
      ];
    }

    const summary = await getSummary(escId);

    const { count, rows } = await Item.findAndCountAll({
      where,
      include: [{ ...componentInclude, required: true }],
      limit,
      offset,
      order: [
        [...sortMap[sortKey], sortOrder],
        ["escd_id", "ASC"],
      ],
    });

    return res.status(200).json({
      success: true,
      message: "Salary components fetched successfully",
      data: rows.map(toApi),
      summary,
      pagination: {
        currentPage: page,
        totalItems: count,
        totalPages: Math.max(Math.ceil(count / limit), 1),
        limit,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch salary components");
  }
};

exports.addComponents = async (req, res) => {
  try {
    const escId = parseId(req.params.id, "id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by");

    const list = Array.isArray(req.body.components) ? req.body.components : [req.body];
    const entries = normalizeEntries(list);
    const warnings = findIgnoredKeys(Array.isArray(req.body.components) ? list : []);
    const notes = [];

    await sequelize.transaction(async (t) => {
      const config = await lockCurrentConfig(escId, t);
      await saveComponents(escId, entries, t, {
        replace: false,
        requireBalanced: req.body.require_balanced === true,
        notes,
      });
      await touchHeader(config, updatedBy, t);
    });

    warnings.push(...notes);

    return res.status(201).json({
      success: true,
      message: "Salary component(s) added successfully",
      ...(warnings.length > 0 ? { warnings } : {}),
      data: await loadFull(escId),
    });
  } catch (error) {
    return sendError(res, error, "Failed to add salary component");
  }
};

exports.updateComponent = async (req, res) => {
  try {
    const escId = parseId(req.params.id, "id");
    const escdId = parseId(req.params.escdId, "component id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by");

    const { calculation_type, calculation_base, value, reset_to_default } = req.body;
    const overrideInput = hasVal(req.body.override_amount)
      ? req.body.override_amount
      : req.body.modified_value;

    if (req.body.pcm_id !== undefined) {
      return res.status(400).json({
        success: false,
        message: "pcm_id cannot be changed. Delete this row and add a new one",
      });
    }
    if (
      reset_to_default !== true &&
      !hasVal(overrideInput) &&
      !hasVal(calculation_type) &&
      !hasVal(calculation_base) &&
      !hasVal(value)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Send at least one of override_amount, calculation_type, calculation_base, value or reset_to_default",
      });
    }

    const warnings = [];

    await sequelize.transaction(async (t) => {
      const config = await lockCurrentConfig(escId, t);

      const row = await Item.findOne({
        where: { escd_id: escdId, escd_esc_id: escId },
        transaction: t,
      });
      if (!row) throw new ApiError(404, "Salary component not found in this configuration");

      const master = await Master.findByPk(row.escd_pcm_id, { transaction: t });

      let decision;

      if (reset_to_default === true) {
        decision = {
          calcType: master.pcm_calculation_type,
          base: master.pcm_calculation_type === "PERCENTAGE" ? master.pcm_calculation_base : null,
          value: master.pcm_value,
          note: null,
        };
      } else {
        decision = decideCalculation(
          {
            calculation_type,
            calculation_base,
            value,
            override_amount: overrideInput,
          },
          {
            calcType: row.escd_calculation_type,
            base: row.escd_calculation_base,
            value: row.escd_value,
            masterBase: master.pcm_calculation_base,
          }
        );
      }

      const error = validateComponent({
        code: master.pcm_code,
        type: row.escd_component_type,
        calcType: decision.calcType,
        base: decision.base,
        value: decision.value,
      });
      if (error) throw new ApiError(400, `${master.pcm_code}: ${withHint(error)}`);

      await row.update(
        {
          escd_calculation_type: decision.calcType,
          escd_calculation_base: decision.base,
          escd_value: Number(decision.value),
        },
        { transaction: t }
      );

      if (decision.note) warnings.push(`${master.pcm_code}: ${decision.note}`);

      await recalculate(escId, t, { requireBalanced: req.body.require_balanced === true });
      await touchHeader(config, updatedBy, t);
    });

    return res.status(200).json({
      success: true,
      message: "Salary component updated successfully",
      ...(warnings.length > 0 ? { warnings } : {}),
      data: await loadFull(escId),
    });
  } catch (error) {
    return sendError(res, error, "Failed to update salary component");
  }
};

exports.removeComponent = async (req, res) => {
  try {
    const escId = parseId(req.params.id, "id");
    const escdId = parseId(req.params.escdId, "component id");
    const updatedBy = parseUserId(req.query.updated_by, "updated_by");

    await sequelize.transaction(async (t) => {
      const config = await lockCurrentConfig(escId, t);

      const row = await Item.findOne({
        where: { escd_id: escdId, escd_esc_id: escId },
        transaction: t,
      });
      if (!row) throw new ApiError(404, "Salary component not found in this configuration");

      await row.destroy({ transaction: t });
      await recalculate(escId, t);
      await touchHeader(config, updatedBy, t);
    });

    return res.status(200).json({
      success: true,
      message: "Salary component removed successfully",
      data: await loadFull(escId),
    });
  } catch (error) {
    return sendError(res, error, "Failed to remove salary component");
  }
};