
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
  "amount",
  "override_amount",
  "modified_value",
];

const HARMLESS_KEYS = [
  "escd_id",
  "escd_esc_id",
  "escd_component_type",
  "escd_monthly_amount",
  "escd_annual_amount",
  "escd_override_amount",
  "escd_created_at",
  "payrollComponent",
  "default_calculation_type",
  "default_calculation_base",
  "default_value",
  "is_overridden",
  "reset_to_default",
];

const round2 = (n) =>
  Math.round((Number(n) + Number.EPSILON) * 100) / 100;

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
  new Date().toLocaleDateString("en-CA", {
    timeZone: "Asia/Kolkata",
  });

const formatIstDateTime = (value) => {
  if (!value) return null;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );

  return `${values.day}-${values.month}-${values.year} ${values.hour}:${values.minute}:${values.second}`;
};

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

  if (isNaN(n) || n <= 0) {
    throw new ApiError(400, `${field} must be a valid user id`);
  }

  return n;
};

const employeeInclude = {
  model: Personal,
  as: "employee",
  required: true,
  attributes: [
    "pr_id",
    "pr_first_name",
    "pr_last_name",
    "pr_is_active",
  ],
  include: [
    {
      model: Organizations,
      as: "organizations",
      required: false,
      attributes: ["or_official_email"],
      separate: false,
      limit: 1,
      order: [["or_id", "DESC"]],
    },
  ],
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
    return res.status(error.status).json({
      success: false,
      message: error.message,
    });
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
      message:
        "Invalid reference: check the user id (created_by / updated_by) and other ids",
    });
  }

  return res.status(500).json({
    success: false,
    message: fallbackMessage,
    error: error.message,
  });
};

const validateAnnualCtc = (value) => {
  if (!hasVal(value) || isNaN(Number(value))) {
    return "esc_annual_ctc must be a number";
  }

  if (Number(value) <= 0) {
    return "esc_annual_ctc must be greater than zero";
  }

  if (Number(value) > MAX_CTC) {
    return "esc_annual_ctc is too large";
  }

  return null;
};

const validateComponent = ({ code, type, calcType, base, value }) => {
  if (!CALC_TYPES.includes(calcType)) {
    return "calculation_type must be FIXED or PERCENTAGE";
  }

  if (!hasVal(value) || isNaN(Number(value))) {
    return "value must be a number";
  }

  if (Number(value) < 0) {
    return "value cannot be negative";
  }

  if (Number(value) > MAX_VALUE) {
    return "value is too large";
  }

  if (calcType === "FIXED") {
    if (base) {
      return "calculation_base must be empty for FIXED";
    }
  } else {
    if (!base) {
      return "calculation_base is required for PERCENTAGE";
    }

    if (!CALC_BASES.includes(base)) {
      return "calculation_base must be BASIC, GROSS or CTC";
    }

    if (Number(value) > 100) {
      return "value must be between 0 and 100 for PERCENTAGE";
    }

    if (base === code) {
      return "a component cannot be a percentage of itself";
    }

    if (type === "EARNING" && base === "GROSS") {
      return "an earning cannot be calculated on GROSS (it would be circular)";
    }
  }

  if (
    code === "BASIC" &&
    type === "EARNING" &&
    !(calcType === "FIXED" || base === "CTC")
  ) {
    return "BASIC must be FIXED or a percentage of CTC";
  }

  return null;
};

const withHint = (error) =>
  error.includes("between 0 and 100")
    ? `${error}. To set a fixed monthly amount send override_amount`
    : error;

const decideCalculation = (input, defaults) => {
  const calcType = hasVal(input.calculation_type)
    ? up(input.calculation_type)
    : defaults.calcType;

  const rawValue = hasVal(input.value)
    ? input.value
    : defaults.value;

  if (calcType === "FIXED") {
    return {
      calcType: "FIXED",
      base: null,
      value: rawValue,
      note: null,
    };
  }

  if (calcType === "PERCENTAGE") {
    const base = hasVal(input.calculation_base)
      ? up(input.calculation_base)
      : defaults.base || defaults.masterBase || null;

    return {
      calcType: "PERCENTAGE",
      base,
      value: rawValue,
      note: null,
    };
  }

  throw new ApiError(400, "calculation_type must be FIXED or PERCENTAGE");
};

/*
 * Annual calculation engine.
 *
 * overrideAmount is a manually entered MONTHLY amount.
 * Its annual equivalent is overrideAmount * 12.
 */
const calculate = (items, annualCtc) => {
  const annual = new Map();
  const ctc = Number(annualCtc);

  const hasOverride = (item) =>
    item.overrideAmount !== null &&
    item.overrideAmount !== undefined;

  const percentageAmount = (item, baseAmount) =>
    round2((Number(baseAmount) * Number(item.value)) / 100);

  // 1. FIXED components and manually overridden components.
  items.forEach((item) => {
    if (hasOverride(item)) {
      annual.set(item.id, round2(Number(item.overrideAmount) * 12));
    } else if (item.calcType === "FIXED") {
      annual.set(item.id, round2(Number(item.value) * 12));
    }
  });

  // 2. Percentage of CTC.
  items.forEach((item) => {
    if (
      !hasOverride(item) &&
      item.calcType === "PERCENTAGE" &&
      item.base === "CTC"
    ) {
      annual.set(item.id, percentageAmount(item, ctc));
    }
  });

  // 3. Percentage of BASIC.
  const hasBasicPercentage = items.some(
    (item) =>
      !hasOverride(item) &&
      item.calcType === "PERCENTAGE" &&
      item.base === "BASIC"
  );

  if (hasBasicPercentage) {
    const basic = items.find(
      (item) =>
        item.code === "BASIC" &&
        item.type === "EARNING"
    );

    if (!basic || annual.get(basic.id) === undefined) {
      throw new ApiError(
        400,
        "A BASIC earning component is required because other components are calculated as a percentage of BASIC"
      );
    }

    const basicAnnual = annual.get(basic.id);

    items.forEach((item) => {
      if (
        !hasOverride(item) &&
        item.calcType === "PERCENTAGE" &&
        item.base === "BASIC"
      ) {
        annual.set(item.id, percentageAmount(item, basicAnnual));
      }
    });
  }

  // 4. Annual gross earnings.
  const earningsTotal = round2(
    items
      .filter((item) => item.type === "EARNING")
      .reduce((sum, item) => sum + (annual.get(item.id) || 0), 0)
  );

  // 5. Percentage of GROSS.
  items.forEach((item) => {
    if (
      !hasOverride(item) &&
      item.calcType === "PERCENTAGE" &&
      item.base === "GROSS"
    ) {
      annual.set(item.id, percentageAmount(item, earningsTotal));
    }
  });

  return {
    annual,
    earningsTotal,
  };
};

const buildSummary = (config, rows) => {
  const monthlyCtc = Number(config.esc_monthly_ctc);

  let earnings = 0;
  let deductions = 0;
  let earningsAnnual = 0;
  let deductionsAnnual = 0;

  rows.forEach((row) => {
    const monthlyAmount = Number(row.escd_monthly_amount) || 0;
    const annualAmount = Number(row.escd_annual_amount) || 0;

    if (row.escd_component_type === "EARNING") {
      earnings += monthlyAmount;
      earningsAnnual += annualAmount;
    } else if (row.escd_component_type === "DEDUCTION") {
      deductions += monthlyAmount;
      deductionsAnnual += annualAmount;
    }
  });

  earnings = round2(earnings);
  deductions = round2(deductions);
  earningsAnnual = round2(earningsAnnual);
  deductionsAnnual = round2(deductionsAnnual);

  return {
    component_count: rows.length,
    annual_ctc: Number(config.esc_annual_ctc),
    monthly_ctc: monthlyCtc,
    earnings_total_monthly: earnings,
    earnings_total_annual: earningsAnnual,
    deductions_total_monthly: deductions,
    deductions_total_annual: deductionsAnnual,
    gross_salary_monthly: earnings,
    net_salary_monthly: round2(earnings - deductions),
    unallocated_ctc_monthly: round2(monthlyCtc - earnings),
    unallocated_ctc_annual: round2(
      Number(config.esc_annual_ctc) - earningsAnnual
    ),
    is_balanced: Math.abs(monthlyCtc - earnings) < 0.01,
  };
};

const getSummary = async (escId, transaction) => {
  const config = await Config.findByPk(escId, { transaction });

  if (!config) {
    throw new ApiError(404, "Salary configuration not found");
  }

  const rows = await Item.findAll({
    where: { escd_esc_id: escId },
    attributes: [
      "escd_component_type",
      "escd_monthly_amount",
      "escd_annual_amount",
    ],
    raw: true,
    transaction,
  });

  return buildSummary(config, rows);
};

const recalculate = async (
  escId,
  transaction,
  { requireBalanced = false } = {}
) => {
  const config = await Config.findByPk(escId, { transaction });

  if (!config) {
    throw new ApiError(404, "Salary configuration not found");
  }

  const rows = await Item.findAll({
    where: { escd_esc_id: escId },
    include: [
      {
        model: Master,
        as: "payrollComponent",
        attributes: ["pcm_code"],
      },
    ],
    order: [["escd_id", "ASC"]],
    transaction,
  });

  const items = rows.map((row) => {
    if (!row.payrollComponent) {
      throw new ApiError(
        400,
        `Payroll component master not found for pcm_id: ${row.escd_pcm_id}`
      );
    }

    return {
      id: row.escd_id,
      code: row.payrollComponent.pcm_code,
      type: row.escd_component_type,
      calcType: row.escd_calculation_type,
      base: row.escd_calculation_base,
      value: Number(row.escd_value),
      overrideAmount:
        row.escd_override_amount === null ||
        row.escd_override_amount === undefined
          ? null
          : Number(row.escd_override_amount),
    };
  });

  const { annual } = calculate(items, config.esc_annual_ctc);

  for (const row of rows) {
    const item = items.find((entry) => entry.id === row.escd_id);
    const annualAmount = annual.get(row.escd_id) || 0;

    const monthlyAmount =
      item.overrideAmount !== null
        ? round2(item.overrideAmount)
        : item.calcType === "FIXED"
          ? round2(item.value)
          : round2(annualAmount / 12);

    await row.update(
      {
        escd_annual_amount: annualAmount,
        escd_monthly_amount: monthlyAmount,
      },
      { transaction }
    );
  }

  const summary = await getSummary(escId, transaction);

  if (
    requireBalanced &&
    rows.length > 0 &&
    !summary.is_balanced
  ) {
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
    value: pick("value", "escd_value", "amount"),
    override_amount: pick("override_amount", "modified_value"),
  };
};

const normalizeEntries = (list, allowEmpty = false) => {
  if (!Array.isArray(list)) {
    throw new ApiError(400, "components must be an array");
  }

  if (!allowEmpty && list.length === 0) {
    throw new ApiError(400, "components cannot be empty");
  }

  if (list.length > 50) {
    throw new ApiError(400, "At most 50 components per request");
  }

  const entries = list.map(normalizeEntry);
  const seen = new Set();

  entries.forEach((entry) => {
    const id = parseInt(entry.pcm_id, 10);

    if (isNaN(id)) {
      throw new ApiError(400, "pcm_id is required for every component");
    }

    if (seen.has(id)) {
      throw new ApiError(400, `pcm_id ${id} is repeated in the request`);
    }

    seen.add(id);
  });

  return entries;
};

const findIgnoredKeys = (list) => {
  const warnings = [];

  (Array.isArray(list) ? list : []).forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;

    const ignored = Object.keys(entry).filter(
      (key) =>
        !ENTRY_KEYS.includes(key) &&
        !HARMLESS_KEYS.includes(key)
    );

    if (ignored.length > 0) {
      warnings.push(
        `components[${index}]: ignored unknown field(s): ${ignored.join(
          ", "
        )}. Use value, amount, calculation_type, calculation_base or override_amount`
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

  if (!master) {
    throw new ApiError(400, `Payroll component ${pcmId} not found`);
  }

  if (!master.pcm_is_active) {
    throw new ApiError(400, `${master.pcm_code} is inactive`);
  }

  const type = master.componentType
    ? up(master.componentType.pct_name)
    : "";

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

  if (error) {
    throw new ApiError(400, `${master.pcm_code}: ${error}`);
  }

  let overrideAmount = null;

  if (hasVal(entry.override_amount)) {
    overrideAmount = Number(entry.override_amount);

    if (
      !Number.isFinite(overrideAmount) ||
      overrideAmount < 0 ||
      overrideAmount > MAX_VALUE
    ) {
      throw new ApiError(
        400,
        `${master.pcm_code}: override_amount must be a valid non-negative amount`
      );
    }
  }

  return {
    pcmId,
    master,
    code: master.pcm_code,
    name: master.pcm_name,
    type,
    calcType: decision.calcType,
    base: decision.base,
    value: Number(decision.value),
    overrideAmount,
    note: decision.note,
  };
};

const insertComponents = async (escId, entries, transaction, notes = []) => {
  for (const entry of entries) {
    const result = await resolveEntry(entry, transaction);

    const exists = await Item.findOne({
      where: {
        escd_esc_id: escId,
        escd_pcm_id: result.pcmId,
      },
      transaction,
    });

    if (exists) {
      throw new ApiError(
        409,
        `${result.code} is already added to this configuration`
      );
    }

    await Item.create(
      {
        escd_esc_id: escId,
        escd_pcm_id: result.pcmId,
        escd_component_type: result.type,
        escd_calculation_type: result.calcType,
        escd_calculation_base: result.base,
        escd_value: result.value,
        escd_override_amount: result.overrideAmount,
        escd_monthly_amount: 0,
        escd_annual_amount: 0,
      },
      { transaction }
    );

    if (result.note) {
      notes.push(`${result.code}: ${result.note}`);
    }
  }
};

const saveComponents = async (
  escId,
  entries,
  transaction,
  {
    replace = false,
    requireBalanced = false,
    notes = [],
  } = {}
) => {
  if (replace) {
    await Item.destroy({
      where: { escd_esc_id: escId },
      transaction,
    });
  }

  if (entries.length > 0) {
    await insertComponents(escId, entries, transaction, notes);
  }

  return recalculate(escId, transaction, { requireBalanced });
};

/* Updated API serializer: manual override is included in is_overridden. */
const toApi = (row) => {
  const result = row.toJSON();
  const master = result.payrollComponent || {};

  if (result.escd_created_at) {
    result.escd_created_at = formatIstDateTime(result.escd_created_at);
  }

  const defaultBase = master.pcm_calculation_base || null;
  const currentBase = result.escd_calculation_base || null;

  result.default_calculation_type =
    master.pcm_calculation_type || null;

  result.default_calculation_base = defaultBase;

  result.default_value =
    master.pcm_value !== undefined
      ? Number(master.pcm_value)
      : null;

  const hasMonthlyOverride =
    result.escd_override_amount !== null &&
    result.escd_override_amount !== undefined;

  const calculationChanged =
    result.escd_calculation_type !== master.pcm_calculation_type ||
    currentBase !== defaultBase ||
    Number(result.escd_value) !== Number(master.pcm_value);

  result.is_overridden = hasMonthlyOverride || calculationChanged;

  return result;
};

const loadFull = async (escId) => {
  const header = await Config.findByPk(escId, {
    include: [employeeInclude],
  });

  if (!header) return null;

  const items = await Item.findAll({
    where: { escd_esc_id: escId },
    include: [componentInclude],
    order: [
      [
        { model: Master, as: "payrollComponent" },
        "pcm_display_order",
        "ASC",
      ],
      ["escd_id", "ASC"],
    ],
  });

  const summary = await getSummary(escId);
  const json = header.toJSON();

  if (json.esc_created_at) {
    json.esc_created_at = formatIstDateTime(json.esc_created_at);
  }

  if (json.esc_updated_at) {
    json.esc_updated_at = formatIstDateTime(json.esc_updated_at);
  }

  if (json.employee) {
    const orgs = Array.isArray(json.employee.organizations)
      ? json.employee.organizations
      : json.employee.organizations
        ? [json.employee.organizations]
        : [];

    const latestOrg = orgs
      .slice()
      .sort((a, b) => Number(b.or_id) - Number(a.or_id))[0];

    json.employee.official_email = latestOrg
      ? latestOrg.or_official_email || null
      : null;

    delete json.employee.organizations;
  }

  return {
    ...json,
    components: items.map(toApi),
    summary,
  };
};

const assertCurrent = (config) => {
  if (!config) {
    throw new ApiError(404, "Salary configuration not found");
  }

  if (!config.esc_is_current) {
    throw new ApiError(
      409,
      "Only the current salary configuration can be changed. Create a new configuration for a revision"
    );
  }
};

const lockCurrentConfig = async (escId, transaction) => {
  const config = await Config.findByPk(escId, {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  assertCurrent(config);
  return config;
};

const touchHeader = (config, updatedBy, transaction) =>
  config.update(
    {
      esc_updated_by:
        updatedBy !== null ? updatedBy : config.esc_updated_by,
      esc_updated_at: new Date(),
    },
    { transaction }
  );

/* =========================================================
   GET ALL CONFIGURATIONS
========================================================= */

exports.getAllConfigurations = async (req, res) => {
  try {
    const {
      status,
      employee_id,
      esc_pr_id,
      department_id,
      search,
      page: pageParam,
      limit: limitParam,
      include_components = "true",
      include_summary = "true",
      sortBy,
      sortOrder,
    } = req.query;

    const includeComponents =
      String(include_components).toLowerCase() !== "false";

    const includeSummary =
      String(include_summary).toLowerCase() !== "false";

    const paginationEnabled =
      pageParam !== undefined || limitParam !== undefined;

    const page = Math.max(parseInt(pageParam, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(limitParam, 10) || 20, 1), 100);
    const offset = (page - 1) * limit;

    const where = {};

    const statusFilter = String(status || "all").trim().toLowerCase();

    if (statusFilter === "current") where.esc_is_current = true;
    else if (statusFilter === "past") where.esc_is_current = false;

    const employeeFilter = esc_pr_id || employee_id;

    if (employeeFilter) {
      const numeric = parseInt(employeeFilter, 10);

      if (!isNaN(numeric)) {
        where.esc_pr_id = numeric;
      } else {
        const orgs = await Organizations.findAll({
          where: {
            or_emp_id: { [Op.iLike]: `%${employeeFilter}%` },
          },
          attributes: ["pr_id"],
          raw: true,
        });

        const ids = [
          ...new Set(orgs.map((o) => Number(o.pr_id)).filter(Boolean)),
        ];

        if (!ids.length) {
          return res.status(200).json({
            success: true,
            message:
              "No salary configurations found for the given employee code",
            data: [],
            total: 0,
          });
        }

        where.esc_pr_id = { [Op.in]: ids };
      }
    }

    const allowedSort = [
      "esc_id",
      "esc_effective_from",
      "esc_annual_ctc",
      "esc_created_at",
    ];

    const sortField = allowedSort.includes(sortBy)
      ? sortBy
      : "esc_effective_from";

    const sortDir =
      String(sortOrder).toUpperCase() === "ASC" ? "ASC" : "DESC";

    const queryOptions = {
      where,
      order: [
        [sortField, sortDir],
        ["esc_id", "DESC"],
      ],
    };

    if (paginationEnabled) {
      queryOptions.limit = limit;
      queryOptions.offset = offset;
    }

    const { count, rows } = await Config.findAndCountAll(queryOptions);

    const configurations = await Promise.all(
      rows.map(async (record) => {
        const config = record.toJSON();

        if (config.esc_created_at) {
          config.esc_created_at = formatIstDateTime(config.esc_created_at);
        }

        if (config.esc_updated_at) {
          config.esc_updated_at = formatIstDateTime(config.esc_updated_at);
        }

        let components = null;
        let summary = null;

        if (includeComponents) {
          const items = await Item.findAll({
            where: { escd_esc_id: record.esc_id },
            include: [componentInclude],
            order: [
              [
                { model: Master, as: "payrollComponent" },
                "pcm_display_order",
                "ASC",
              ],
              ["escd_id", "ASC"],
            ],
          });

          components = items.map(toApi);
        }

        if (includeSummary) {
          summary = await getSummary(record.esc_id);
        }

        return {
          ...config,
          status: config.esc_is_current ? "Current" : "Past",
          components,
          summary,
        };
      })
    );

    let filtered = configurations;

    if (department_id) {
      const deptNum = parseInt(department_id, 10);
      const prIds = [...new Set(configurations.map((c) => c.esc_pr_id))];

      const orgs = await Organizations.findAll({
        where: {
          pr_id: { [Op.in]: prIds },
          or_department_id: deptNum,
        },
        attributes: ["pr_id"],
        raw: true,
      });

      const allowed = new Set(
        orgs.map((o) => Number(o.pr_id)).filter(Boolean)
      );

      filtered = filtered.filter((c) => allowed.has(Number(c.esc_pr_id)));
    }

    if (search && String(search).trim()) {
      const term = String(search).trim().toLowerCase();
      const prIds = [...new Set(filtered.map((c) => c.esc_pr_id))];

      const [persons, orgs] = await Promise.all([
        Personal.findAll({
          where: { pr_id: { [Op.in]: prIds } },
          attributes: ["pr_id", "pr_first_name", "pr_last_name"],
          raw: true,
        }),
        Organizations.findAll({
          where: { pr_id: { [Op.in]: prIds } },
          attributes: ["pr_id", "or_emp_id"],
          raw: true,
        }),
      ]);

      const codeByEmp = new Map();

      orgs.forEach((o) => {
        const id = Number(o.pr_id);
        if (!codeByEmp.has(id)) codeByEmp.set(id, String(o.or_emp_id || ""));
      });

      const personByEmp = new Map(
        persons.map((p) => [Number(p.pr_id), p])
      );

      const matchedIds = new Set();

      filtered.forEach((c) => {
        const id = Number(c.esc_pr_id);
        const p = personByEmp.get(id);

        const fullName = p
          ? `${p.pr_first_name || ""} ${p.pr_last_name || ""}`
              .toLowerCase()
              .trim()
          : "";

        const code = (codeByEmp.get(id) || "").toLowerCase();

        if (fullName.includes(term) || code.includes(term)) {
          matchedIds.add(id);
        }
      });

      filtered = filtered.filter((c) =>
        matchedIds.has(Number(c.esc_pr_id))
      );
    }

    const prIds = [...new Set(filtered.map((c) => c.esc_pr_id))];

    const [persons, orgs] = await Promise.all([
      Personal.findAll({
        where: { pr_id: { [Op.in]: prIds } },
        attributes: [
          "pr_id",
          "pr_first_name",
          "pr_last_name",
          "pr_email",
          "pr_is_active",
        ],
        raw: true,
      }),
      Organizations.findAll({
        where: { pr_id: { [Op.in]: prIds } },
        attributes: [
          "pr_id",
          "or_id",
          "or_emp_id",
          "or_department_id",
          "or_joining_date",
          "or_is_active",
        ],
        include: [
          {
            model: db.DepartmentMaster,
            as: "department",
            attributes: ["DepartmentId", "DepartmentName"],
            required: false,
          },
        ],
        order: [["or_id", "DESC"]],
      }),
    ]);

    const personMap = new Map(
      persons.map((p) => [Number(p.pr_id), p])
    );

    const latestOrgMap = new Map();

    orgs.forEach((o) => {
      const plain = o.toJSON ? o.toJSON() : o;
      const id = Number(plain.pr_id);
      if (id && !latestOrgMap.has(id)) latestOrgMap.set(id, plain);
    });

    const enriched = filtered.map((c) => {
      const id = Number(c.esc_pr_id);
      const p = personMap.get(id);
      const org = latestOrgMap.get(id);

      const departmentId = org?.or_department_id ?? null;
      const departmentName =
        org?.department?.DepartmentName || org?.department_name || null;
      const joiningDate = org?.or_joining_date || null;
      const employeeCode = org?.or_emp_id || null;

      let isActive = p?.pr_is_active;

      if (isActive === undefined || isActive === null) {
        isActive = org?.or_is_active ?? null;
      }

      return {
        ...c,
        employee_name: p
          ? [p.pr_first_name, p.pr_last_name].filter(Boolean).join(" ")
          : null,
        employee_id: employeeCode,
        department_id: departmentId,
        department_name: departmentName,
        joining_date: joiningDate,
        employee_status:
          isActive === true
            ? "Active"
            : isActive === false
              ? "Inactive"
              : null,
        employee: p
          ? {
              pr_id: p.pr_id,
              employee_name: [p.pr_first_name, p.pr_last_name]
                .filter(Boolean)
                .join(" "),
              employee_id: employeeCode,
              pr_email: p.pr_email,
              is_active: isActive,
              department_id: departmentId,
              department_name: departmentName,
              joining_date: joiningDate,
            }
          : null,
      };
    });

    const timeline = enriched.map((c) => ({
      esc_id: c.esc_id,
      esc_pr_id: c.esc_pr_id,
      employee_name: c.employee_name,
      employee_id: c.employee_id,
      department_id: c.department_id,
      department_name: c.department_name,
      employee_status: c.employee_status,
      joining_date: c.joining_date,
      esc_effective_from: c.esc_effective_from,
      esc_effective_to: c.esc_effective_to,
      esc_is_current: c.esc_is_current,
      status: c.status,
      esc_annual_ctc: c.esc_annual_ctc,
      esc_monthly_ctc: c.esc_monthly_ctc,
      esc_remarks: c.esc_remarks,
      esc_created_at: c.esc_created_at,
      esc_updated_at: c.esc_updated_at,
    }));

    const response = {
      success: true,
      message: "All salary configurations fetched successfully",
      data: enriched,
      timeline,
      total: count,
      totals: {
        returned: enriched.length,
        current: enriched.filter((c) => c.esc_is_current).length,
        past: enriched.filter((c) => !c.esc_is_current).length,
      },
    };

    if (paginationEnabled) {
      response.pagination = {
        currentPage: page,
        limit,
        totalRecords: count,
        totalPages: Math.max(Math.ceil(count / limit), 1),
      };
    }

    return res.status(200).json(response);
  } catch (error) {
    return sendError(res, error, "Failed to fetch all salary configurations");
  }
};

/* =========================================================
   GET ALL EMPLOYEE SALARY CONFIGURATIONS
========================================================= */

exports.getAll = async (req, res) => {
  try {
    const {
      page: pageParam,
      limit: limitParam,
      search,
      department_id,
      departmentId,
      configuration_status,
      sortBy,
      sortOrder,
    } = req.query;

    const paginationEnabled =
      pageParam !== undefined || limitParam !== undefined;

    const page = Math.max(parseInt(pageParam, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(limitParam, 10) || 10, 1), 100);
    const offset = (page - 1) * limit;

    const DepartmentMaster = db.DepartmentMaster;

    const formatDate = (date) => {
      if (!date) return null;

      const d = new Date(date);
      if (Number.isNaN(d.getTime())) return null;

      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      }).formatToParts(d);

      const values = Object.fromEntries(
        parts
          .filter((part) => part.type !== "literal")
          .map((part) => [part.type, part.value])
      );

      return `${values.day}-${values.month}-${values.year}`;
    };

    const normalizeStatus = (value) =>
      String(value || "").trim().toLowerCase();

    const organizationRows = await Organizations.findAll({
      include: [
        {
          model: DepartmentMaster,
          as: "department",
          required: false,
        },
      ],
      order: [["or_id", "DESC"]],
    });

    const latestOrganizationMap = new Map();

    organizationRows.forEach((record) => {
      const organization = record.toJSON();
      const employeeId = Number(organization.pr_id);

      if (employeeId && !latestOrganizationMap.has(employeeId)) {
        latestOrganizationMap.set(employeeId, organization);
      }
    });

    const inactiveEmployeeIds = [];

    latestOrganizationMap.forEach((organization, employeeId) => {
      if (organization.or_is_active !== true) {
        inactiveEmployeeIds.push(employeeId);
      }
    });

    const selectedDepartmentId = department_id || departmentId;
    let departmentEmployeeIds = null;

    if (selectedDepartmentId) {
      const departmentIdNumber = parseInt(selectedDepartmentId, 10);
      departmentEmployeeIds = [];

      latestOrganizationMap.forEach((organization, employeeId) => {
        if (
          Number(organization.or_department_id) === departmentIdNumber
        ) {
          departmentEmployeeIds.push(employeeId);
        }
      });
    }

    const currentConfigurations = await Config.findAll({
      where: { esc_is_current: true },
      order: [
        ["esc_effective_from", "DESC"],
        ["esc_id", "DESC"],
      ],
    });

    const configurationMap = new Map();

    currentConfigurations.forEach((record) => {
      const configuration = record.toJSON();
      const employeeId = Number(configuration.esc_pr_id);

      if (employeeId && !configurationMap.has(employeeId)) {
        configurationMap.set(employeeId, configuration);
      }
    });

    const employeeWhere = { pr_is_active: true };
    const employeeIdConditions = [];

    if (inactiveEmployeeIds.length > 0) {
      employeeIdConditions.push({ [Op.notIn]: inactiveEmployeeIds });
    }

    if (departmentEmployeeIds !== null) {
      employeeIdConditions.push({ [Op.in]: departmentEmployeeIds });
    }

    const configStatus = normalizeStatus(configuration_status);
    const configuredIds = Array.from(configurationMap.keys());

    if (configStatus === "configured") {
      employeeIdConditions.push({ [Op.in]: configuredIds });
    } else if (configStatus === "unconfigured") {
      employeeIdConditions.push({ [Op.notIn]: configuredIds });
    }

    if (employeeIdConditions.length > 0) {
      employeeWhere.pr_id = { [Op.and]: employeeIdConditions };
    }

    if (search && String(search).trim()) {
      const searchValue = String(search).trim();
      const searchLower = searchValue.toLowerCase();
      const matchingOrganizationIds = [];

      latestOrganizationMap.forEach((organization, employeeId) => {
        const employeeCode = String(organization.or_emp_id || "").toLowerCase();
        const departmentName = String(
          organization.department?.DepartmentName || ""
        ).toLowerCase();

        if (
          employeeCode.includes(searchLower) ||
          departmentName.includes(searchLower)
        ) {
          matchingOrganizationIds.push(employeeId);
        }
      });

      const matchingConfigurationIds = [];

      configurationMap.forEach((configuration, employeeId) => {
        const annualCtc = String(configuration.esc_annual_ctc || "");
        const monthlyCtc = String(configuration.esc_monthly_ctc || "");
        const effectiveFrom = String(configuration.esc_effective_from || "");

        if (
          annualCtc.includes(searchValue) ||
          monthlyCtc.includes(searchValue) ||
          effectiveFrom.includes(searchValue)
        ) {
          matchingConfigurationIds.push(employeeId);
        }
      });

      const matchingIds = [
        ...new Set([
          ...matchingOrganizationIds,
          ...matchingConfigurationIds,
        ]),
      ];

      employeeWhere[Op.and] = [
        ...(employeeWhere[Op.and] || []),
        {
          [Op.or]: [
            { pr_first_name: { [Op.iLike]: `%${searchValue}%` } },
            { pr_last_name: { [Op.iLike]: `%${searchValue}%` } },
            { pr_email: { [Op.iLike]: `%${searchValue}%` } },
            { pr_id: { [Op.in]: matchingIds } },
          ],
        },
      ];
    }

    const allowedSortFields = ["pr_id", "pr_first_name"];
    const selectedSortField = allowedSortFields.includes(sortBy)
      ? sortBy
      : "pr_id";

    const selectedSortOrder =
      String(sortOrder).toUpperCase() === "ASC" ? "ASC" : "DESC";

    const queryOptions = {
      where: employeeWhere,
      order: [[selectedSortField, selectedSortOrder]],
    };

    if (paginationEnabled) {
      queryOptions.limit = limit;
      queryOptions.offset = offset;
    }

    const { count, rows } = await Personal.findAndCountAll(queryOptions);

    const employees = rows.map((employee) => {
      const emp = employee.toJSON();
      const employeeId = Number(emp.pr_id);
      const organization = latestOrganizationMap.get(employeeId) || null;
      const configuration = configurationMap.get(employeeId) || null;

      const employeeIsActive =
        emp.pr_is_active === true &&
        (!organization || organization.or_is_active === true);

      return {
        pr_id: emp.pr_id,
        employee_id: organization ? organization.or_emp_id : null,
        pr_first_name: emp.pr_first_name,
        pr_last_name: emp.pr_last_name,
        employee_name: [emp.pr_first_name, emp.pr_last_name]
          .filter(Boolean)
          .join(" "),
        pr_email: emp.pr_email,
        department_id: organization
          ? organization.or_department_id
          : null,
        department_name: organization
          ? organization.department?.DepartmentName || null
          : null,
        employee_status: employeeIsActive ? "Active" : "Inactive",
        joining_date: organization
          ? formatDate(organization.or_joining_date)
          : null,
        validity_date: organization
          ? formatDate(organization.or_validity_date)
          : null,
        esc_id: configuration ? configuration.esc_id : null,
        annual_ctc: configuration ? configuration.esc_annual_ctc : null,
        monthly_ctc: configuration ? configuration.esc_monthly_ctc : null,
        effective_from: configuration
          ? formatDate(configuration.esc_effective_from)
          : null,
        effective_to: configuration
          ? formatDate(configuration.esc_effective_to)
          : null,
        is_current: configuration
          ? configuration.esc_is_current
          : false,
        is_configured: Boolean(configuration),
        configuration_status: configuration
          ? "Configured"
          : "Not Configured",
      };
    });

    const activeEmployees = employees.filter(
      (employee) => employee.employee_status === "Active"
    );

    const response = {
      success: true,
      message: "Employee salary configuration list fetched successfully",
      data: activeEmployees,
      total: count,
    };

    if (paginationEnabled) {
      response.pagination = {
        currentPage: page,
        limit,
        totalRecords: count,
        totalPages: Math.ceil(count / limit),
      };
    }

    return res.status(200).json(response);
  } catch (error) {
    console.error("Get employee salary configuration list error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch employee salary configuration list",
      error: error.message,
    });
  }
};

/* =========================================================
   GET CONFIGURATION BY ID
========================================================= */

exports.getById = async (req, res) => {
  try {
    const data = await loadFull(parseId(req.params.id, "id"));

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Salary configuration not found",
      });
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    return sendError(res, error, "Failed to fetch salary configuration");
  }
};

/* =========================================================
   GET CURRENT CONFIGURATION BY EMPLOYEE
========================================================= */

exports.getCurrentByEmployee = async (req, res) => {
  try {
    const prId = parseId(req.params.prId, "employee id");

    const header = await Config.findOne({
      where: {
        esc_pr_id: prId,
        esc_is_current: true,
      },
      attributes: ["esc_id"],
    });

    if (!header) {
      return res.status(404).json({
        success: false,
        message: "No current salary configuration found for this employee",
      });
    }

    const data = await loadFull(header.esc_id);

    const organization = await Organizations.findOne({
      where: { pr_id: prId },
      attributes: ["or_department_id"],
      include: [
        {
          model: db.DepartmentMaster,
          as: "department",
          attributes: ["DepartmentName"],
          required: false,
        },
      ],
      order: [["or_id", "DESC"]],
    });

    data.employee.department_id =
      organization?.or_department_id || null;

    data.employee.department_name =
      organization?.department?.DepartmentName || null;

    return res.status(200).json({ success: true, data });
  } catch (error) {
    return sendError(
      res,
      error,
      "Failed to fetch current salary configuration"
    );
  }
};

/* =========================================================
   PREVIEW
========================================================= */

exports.preview = async (req, res) => {
  try {
    const ctcError = validateAnnualCtc(req.body.esc_annual_ctc);

    if (ctcError) {
      return res.status(400).json({
        success: false,
        message: ctcError,
      });
    }

    const entries = normalizeEntries(req.body.components);
    const annualCtc = round2(req.body.esc_annual_ctc);
    const monthlyCtc = round2(annualCtc / 12);

    const resolved = [];

    for (const entry of entries) {
      resolved.push(await resolveEntry(entry));
    }

    const items = resolved.map((result, index) => ({
      id: index,
      code: result.code,
      type: result.type,
      calcType: result.calcType,
      base: result.base,
      value: result.value,
      overrideAmount: result.overrideAmount,
    }));

    const { annual } = calculate(items, annualCtc);

    const rows = resolved
      .map((result, index) => {
        const annualAmount = annual.get(index) || 0;

        const monthlyAmount =
          result.overrideAmount !== null
            ? round2(result.overrideAmount)
            : result.calcType === "FIXED"
              ? round2(result.value)
              : round2(annualAmount / 12);

        const defaultBase =
          result.master.pcm_calculation_base || null;

        const hasOverride = result.overrideAmount !== null;

        const calculationChanged =
          result.calcType !== result.master.pcm_calculation_type ||
          (result.base || null) !== defaultBase ||
          result.value !== Number(result.master.pcm_value);

        return {
          pcm_id: result.pcmId,
          pcm_code: result.code,
          pcm_name: result.name,
          display_order: result.master.pcm_display_order,
          escd_component_type: result.type,
          escd_calculation_type: result.calcType,
          escd_calculation_base: result.base,
          escd_value: result.value,

          escd_override_amount: result.overrideAmount,

          default_calculation_type:
            result.master.pcm_calculation_type,
          default_calculation_base: defaultBase,
          default_value: Number(result.master.pcm_value),

          is_overridden: hasOverride || calculationChanged,

          escd_annual_amount: annualAmount,
          escd_monthly_amount: monthlyAmount,
        };
      })
      .sort((a, b) => a.display_order - b.display_order);

    const summary = buildSummary(
      {
        esc_annual_ctc: annualCtc,
        esc_monthly_ctc: monthlyCtc,
      },
      rows
    );

    const warnings = [...findIgnoredKeys(req.body.components)];

    resolved.forEach((result) => {
      if (result.note) warnings.push(`${result.code}: ${result.note}`);
    });

    if (summary.unallocated_ctc_monthly < 0) {
      warnings.push(
        `Earnings exceed the monthly CTC by ${Math.abs(
          summary.unallocated_ctc_monthly
        )}. Saving will be rejected`
      );
    } else if (!summary.is_balanced) {
      warnings.push(
        `${summary.unallocated_ctc_monthly} of the monthly CTC is not allocated to any earning`
      );
    }

    return res.status(200).json({
      success: true,
      message: "Salary preview calculated (not saved)",
      data: {
        components: rows,
        summary,
        warnings,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to calculate salary preview");
  }
};

/* =========================================================
   DATE NORMALIZATION
========================================================= */

const normalizeDate = (value) => {
  if (!value) return null;

  const date = String(value).trim();

  if (/^\d{2}-\d{2}-\d{4}$/.test(date)) {
    const [day, month, year] = date.split("-");
    const formatted = `${year}-${month}-${day}`;
    return isValidYmd(formatted) ? formatted : null;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return isValidYmd(date) ? date : null;
  }

  return null;
};

/* =========================================================
   CREATE CONFIGURATION
========================================================= */

exports.create = async (req, res) => {
  try {
    const {
      esc_pr_id,
      esc_annual_ctc,
      esc_remarks,
      esc_effective_from,
      esc_effective_to,
    } = req.body;

    const prId = parseId(esc_pr_id, "esc_pr_id");

    const createdBy = parseUserId(
      req.body.esc_created_by,
      "esc_created_by",
      true
    );

    const ctcError = validateAnnualCtc(esc_annual_ctc);

    if (ctcError) {
      return res.status(400).json({
        success: false,
        message: ctcError,
      });
    }

    const entries =
      req.body.components !== undefined
        ? normalizeEntries(req.body.components, true)
        : [];

    const warnings = findIgnoredKeys(req.body.components);
    const notes = [];

    const employee = await Personal.findByPk(prId);

    if (!employee) {
      return res.status(400).json({
        success: false,
        message: "Invalid esc_pr_id: employee not found",
      });
    }

    if (employee.pr_is_active === false) {
      return res.status(400).json({
        success: false,
        message: "Employee is inactive",
      });
    }

    const todayYmd = new Date().toISOString().slice(0, 10);
    const effectiveFrom = normalizeDate(esc_effective_from || todayYmd);

    if (!effectiveFrom) {
      return res.status(400).json({
        success: false,
        message:
          "Valid esc_effective_from is required (DD-MM-YYYY or YYYY-MM-DD)",
      });
    }

    const effectiveTo = normalizeDate(
      esc_effective_to || "9999-12-31"
    );

    if (!effectiveTo) {
      return res.status(400).json({
        success: false,
        message:
          "Valid esc_effective_to is required (DD-MM-YYYY or YYYY-MM-DD)",
      });
    }

    const org = await Organizations.findOne({
      where: {
        pr_id: prId,
        or_emp_id: { [Op.ne]: null },
      },
      order: [["or_id", "DESC"]],
    });

    const empId =
      org && org.or_emp_id ? String(org.or_emp_id).trim() : "";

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

      if (latest && latest.esc_is_current) {
        await latest.update(
          {
            esc_is_current: false,
            esc_effective_to: shiftYmd(effectiveFrom, -1),
            esc_updated_by: createdBy,
            esc_updated_at: new Date(),
          },
          { transaction: t }
        );
      }

      const header = await Config.create(
        {
          esc_emp_id: empId,
          esc_pr_id: prId,
          esc_annual_ctc: annual,
          esc_monthly_ctc: monthly,
          esc_effective_from: effectiveFrom,
          esc_effective_to: effectiveTo,
          esc_is_current: true,
          esc_remarks: hasVal(esc_remarks)
            ? String(esc_remarks).trim()
            : null,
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
      message: "Annual salary configuration created successfully",
      ...(warnings.length > 0 ? { warnings } : {}),
      data: await loadFull(createdId),
    });
  } catch (error) {
    return sendError(res, error, "Failed to create salary configuration");
  }
};

/* =========================================================
   UPDATE CONFIGURATION
========================================================= */

exports.update = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");

    const {
      esc_annual_ctc,
      esc_effective_from,
      esc_remarks,
    } = req.body;

    if (req.body.esc_pr_id !== undefined) {
      return res.status(400).json({
        success: false,
        message: "esc_pr_id cannot be changed",
      });
    }

    const updatedBy = parseUserId(
      req.body.esc_updated_by,
      "esc_updated_by"
    );

    if (esc_annual_ctc !== undefined) {
      const ctcError = validateAnnualCtc(esc_annual_ctc);

      if (ctcError) {
        return res.status(400).json({
          success: false,
          message: ctcError,
        });
      }
    }

    if (
      esc_effective_from !== undefined &&
      !isValidYmd(esc_effective_from)
    ) {
      return res.status(400).json({
        success: false,
        message: "esc_effective_from must be YYYY-MM-DD",
      });
    }

    const replacing = req.body.components !== undefined;

    const entries = replacing
      ? normalizeEntries(req.body.components, true)
      : null;

    const warnings = replacing
      ? findIgnoredKeys(req.body.components)
      : [];

    const notes = [];

    const changingCore =
      esc_annual_ctc !== undefined ||
      esc_effective_from !== undefined;

    await sequelize.transaction(async (t) => {
      const record = await Config.findByPk(id, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!record) {
        throw new ApiError(404, "Salary configuration not found");
      }

      if (
        (changingCore || replacing) &&
        !record.esc_is_current
      ) {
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

      if (
        esc_effective_from !== undefined &&
        esc_effective_from !== record.esc_effective_from
      ) {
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
              esc_updated_by:
                updatedBy !== null
                  ? updatedBy
                  : previous.esc_updated_by,
              esc_updated_at: new Date(),
            },
            { transaction: t }
          );
        }

        record.esc_effective_from = esc_effective_from;
      }

      if (esc_remarks !== undefined) {
        record.esc_remarks = hasVal(esc_remarks)
          ? String(esc_remarks).trim()
          : null;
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

/* =========================================================
   UPDATE CONFIGURATION STATUS
========================================================= */

exports.updateStatus = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const { is_current, effective_to } = req.body;

    const updatedBy = parseUserId(
      req.body.updated_by,
      "updated_by"
    );

    if (typeof is_current !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "is_current must be true or false",
      });
    }

    if (hasVal(effective_to) && !isValidYmd(effective_to)) {
      return res.status(400).json({
        success: false,
        message: "effective_to must be YYYY-MM-DD",
      });
    }

    await sequelize.transaction(async (t) => {
      const record = await Config.findByPk(id, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!record) {
        throw new ApiError(404, "Salary configuration not found");
      }

      if (record.esc_is_current === is_current) {
        throw new ApiError(
          409,
          `Salary configuration is already ${
            is_current ? "current" : "not current"
          }`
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

        if (!latest || latest.esc_id !== record.esc_id) {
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
          throw new ApiError(
            409,
            "Employee already has a current salary configuration"
          );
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
      message: `Salary configuration ${
        is_current ? "set as current" : "ended"
      } successfully`,
      data: await loadFull(id),
    });
  } catch (error) {
    return sendError(
      res,
      error,
      "Failed to update salary configuration status"
    );
  }
};

/* =========================================================
   RECALCULATE CONFIGURATION
========================================================= */

exports.recalculateConfig = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");

    const updatedBy = parseUserId(
      req.body.updated_by,
      "updated_by"
    );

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
    return sendError(
      res,
      error,
      "Failed to recalculate salary components"
    );
  }
};

/* =========================================================
   GET COMPONENTS
========================================================= */

exports.getComponents = async (req, res) => {
  try {
    const escId = parseId(req.params.id, "id");

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      100
    );

    const offset = (page - 1) * limit;

    const sortMap = {
      display_order: [
        { model: Master, as: "payrollComponent" },
        "pcm_display_order",
      ],
      escd_id: ["escd_id"],
      escd_monthly_amount: ["escd_monthly_amount"],
      escd_annual_amount: ["escd_annual_amount"],
    };

    const sortKey = sortMap[req.query.sortBy]
      ? req.query.sortBy
      : "display_order";

    const sortOrder =
      String(req.query.sortOrder).toUpperCase() === "DESC"
        ? "DESC"
        : "ASC";

    const where = { escd_esc_id: escId };
    const type = up(req.query.type || "");

    if (SUPPORTED_TYPES.includes(type)) {
      where.escd_component_type = type;
    }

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

/* =========================================================
   ADD COMPONENTS
========================================================= */

exports.addComponents = async (req, res) => {
  try {
    const escId = parseId(req.params.id, "id");

    const updatedBy = parseUserId(
      req.body.updated_by,
      "updated_by"
    );

    const list = Array.isArray(req.body.components)
      ? req.body.components
      : [req.body];

    const entries = normalizeEntries(list);

    const warnings = findIgnoredKeys(
      Array.isArray(req.body.components) ? list : []
    );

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

/* =========================================================
   UPDATE COMPONENT
========================================================= */

exports.updateComponent = async (req, res) => {
  try {
    const escId = parseId(req.params.id, "id");
    const escdId = parseId(req.params.escdId, "component id");

    const updatedBy = parseUserId(
      req.body.updated_by,
      "updated_by"
    );

    const {
      calculation_type,
      calculation_base,
      reset_to_default,
    } = req.body;

    const value = hasVal(req.body.value)
      ? req.body.value
      : req.body.amount;

    const overrideKeyProvided =
      Object.prototype.hasOwnProperty.call(
        req.body,
        "override_amount"
      ) ||
      Object.prototype.hasOwnProperty.call(
        req.body,
        "modified_value"
      );

    const overrideInput = hasVal(req.body.override_amount)
      ? req.body.override_amount
      : req.body.modified_value;

    if (req.body.pcm_id !== undefined) {
      return res.status(400).json({
        success: false,
        message:
          "pcm_id cannot be changed. Delete this row and add a new one",
      });
    }

    if (
      reset_to_default !== true &&
      !overrideKeyProvided &&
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
        where: {
          escd_id: escdId,
          escd_esc_id: escId,
        },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!row) {
        throw new ApiError(
          404,
          "Salary component not found in this configuration"
        );
      }

      const master = await Master.findByPk(row.escd_pcm_id, {
        transaction: t,
      });

      if (!master) {
        throw new ApiError(400, "Payroll component master not found");
      }

      let decision;
      let overrideAmount = row.escd_override_amount;

      if (reset_to_default === true) {
        // Restore the original master calculation and remove override.
        decision = {
          calcType: master.pcm_calculation_type,
          base:
            master.pcm_calculation_type === "PERCENTAGE"
              ? master.pcm_calculation_base
              : null,
          value: master.pcm_value,
          note: null,
        };

        overrideAmount = null;
      } else {
        decision = decideCalculation(
          {
            calculation_type,
            calculation_base,
            value,
          },
          {
            calcType: row.escd_calculation_type,
            base: row.escd_calculation_base,
            value: row.escd_value,
            masterBase: master.pcm_calculation_base,
          }
        );

        if (overrideKeyProvided) {
          // Explicit null or empty string clears the override.
          if (!hasVal(overrideInput)) {
            overrideAmount = null;
          } else {
            const parsedOverride = Number(overrideInput);

            if (
              !Number.isFinite(parsedOverride) ||
              parsedOverride < 0 ||
              parsedOverride > MAX_VALUE
            ) {
              throw new ApiError(
                400,
                `${master.pcm_code}: override_amount must be a valid non-negative amount`
              );
            }

            overrideAmount = round2(parsedOverride);
          }
        } else {
          // If formula metadata is edited, remove any previous override.
          const formulaChanged =
            hasVal(calculation_type) ||
            hasVal(calculation_base) ||
            hasVal(value);

          if (formulaChanged) {
            overrideAmount = null;
          }
        }
      }

      const error = validateComponent({
        code: master.pcm_code,
        type: row.escd_component_type,
        calcType: decision.calcType,
        base: decision.base,
        value: decision.value,
      });

      if (error) {
        throw new ApiError(
          400,
          `${master.pcm_code}: ${withHint(error)}`
        );
      }

      await row.update(
        {
          escd_calculation_type: decision.calcType,
          escd_calculation_base: decision.base,
          escd_value: Number(decision.value),
          escd_override_amount: overrideAmount,
        },
        { transaction: t }
      );

      if (decision.note) {
        warnings.push(`${master.pcm_code}: ${decision.note}`);
      }

      await recalculate(escId, t, {
        requireBalanced: req.body.require_balanced === true,
      });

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

/* =========================================================
   REMOVE COMPONENT
========================================================= */

exports.removeComponent = async (req, res) => {
  try {
    const escId = parseId(req.params.id, "id");
    const escdId = parseId(req.params.escdId, "component id");

    const updatedBy = parseUserId(
      req.query.updated_by,
      "updated_by"
    );

    await sequelize.transaction(async (t) => {
      const config = await lockCurrentConfig(escId, t);

      const row = await Item.findOne({
        where: {
          escd_id: escdId,
          escd_esc_id: escId,
        },
        transaction: t,
      });

      if (!row) {
        throw new ApiError(
          404,
          "Salary component not found in this configuration"
        );
      }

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
