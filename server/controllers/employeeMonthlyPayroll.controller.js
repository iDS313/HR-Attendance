const { Op, QueryTypes } = require("sequelize");
const db = require("../models");
const payrollCrypto = require("../utils/payrollCrypto");

const sequelize = db.sequelize;
const Payroll = db.MonthlyPayroll;
const Detail = db.MonthlyPayrollDetail;
const Status = db.PayrollStatus;
const Config = db.EmployeeSalaryConfiguration;
const ConfigItem = db.EmployeeSalaryComponent;
const Master = db.PayrollComponentMaster;
const Adjustment = db.EmployeeSalaryAdjustment;
const Type = db.PayrollComponentType;
const Personal = db.Personal;

/* ================================================================== */
/* Helpers                                                            */
/* ================================================================== */

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const up = (v) => String(v ?? "").trim().toUpperCase();
const hasVal = (v) => v !== undefined && v !== null && v !== "";
const pad2 = (n) => String(n).padStart(2, "0");
const todayIst = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const titleCase = (s) =>
  String(s).toLowerCase().split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
// Must match DB constraint chk_esa_type. Value = allowed nature (null = either)
const ADJUSTMENT_TYPES = {
  ADVANCE: null,
  ARREARS: "EARNING",
  BONUS_ARREARS: "EARNING",
  DEDUCTION_REVERSAL: "EARNING",
  OTHER_EARNING: "EARNING",
  EXCESS_PAYMENT_RECOVERY: "DEDUCTION",
  OTHER_DEDUCTION: "DEDUCTION",
};
const DAY_NAMES = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const parseId = (v, name) => {
  const n = parseInt(v, 10);
  if (isNaN(n) || n <= 0) throw new ApiError(400, `${name} is required and must be a valid id`);
  return n;
};
const parseMonth = (v) => {
  const n = parseInt(v, 10);
  if (isNaN(n) || n < 1 || n > 12) throw new ApiError(400, "month must be between 1 and 12");
  return n;
};
const parseYear = (v) => {
  const n = parseInt(v, 10);
  if (isNaN(n) || n < 2000 || n > 2100) throw new ApiError(400, "year must be between 2000 and 2100");
  return n;
};
const parseIdList = (v, name) => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new ApiError(400, `${name} must be an array`);
  return [...new Set(v.map((x) => parseId(x, `${name} item`)))];
};
const parseNum = (v, name, { min = null } = {}) => {
  if (!hasVal(v) || isNaN(Number(v))) throw new ApiError(400, `${name} must be a number`);
  const n = round2(v);
  if (min !== null && n < min) throw new ApiError(400, `${name} cannot be less than ${min}`);
  return n;
};

const buildPeriod = (year, month) => {
  const totalDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${year}-${pad2(month)}-01`, to: `${year}-${pad2(month)}-${pad2(totalDays)}`, totalDays };
};

const sendError = (res, error, fallback) => {
  if (error instanceof ApiError) return res.status(error.status).json({ success: false, message: error.message });
  console.error(fallback, error);
  if (error.name === "SequelizeUniqueConstraintError")
    return res.status(409).json({ success: false, message: "Duplicate record (payroll already exists for this month?)" });
  if (error.parent && error.parent.code === "23514") {
    const map = {
      chk_esa_type: "adjustment_type is not allowed by the database (constraint chk_esa_type). Check allowed values with: SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'chk_esa_type'",
    };
    return res.status(400).json({
      success: false,
      message: map[error.parent.constraint] || `Value not allowed by database rule ${error.parent.constraint}`,
    });
  }
  if (error.name === "SequelizeForeignKeyConstraintError")
    return res.status(400).json({ success: false, message: "Invalid reference id (user / employee / component type)" });
  return res.status(500).json({ success: false, message: fallback, error: error.message });
};

const loadStatuses = async (transaction) => {
  const rows = await Status.findAll({ where: { ps_code: { [Op.in]: ["DRAFT", "RELEASED", "CANCELLED"] } }, transaction });
  const map = {};
  rows.forEach((r) => (map[r.ps_code] = r.ps_id));
  if (!map.DRAFT || !map.RELEASED || !map.CANCELLED)
    throw new ApiError(500, "payroll_status rows DRAFT, RELEASED and CANCELLED are missing");
  return map;
};

const findActivePayroll = (prId, year, month, statuses, transaction, lock = false) =>
  Payroll.findOne({
    where: { mp_pr_id: prId, mp_year: year, mp_month: month, mp_ps_status: { [Op.ne]: statuses.CANCELLED } },
    order: [["mp_id", "DESC"]],
    transaction,
    ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
  });

/* ================================================================== */
/* Salary configuration                                               */
/* ================================================================== */

const findConfigForMonth = (prId, from, to, transaction) =>
  Config.findOne({
    where: {
      esc_pr_id: prId,
      esc_effective_from: { [Op.lte]: to },
      [Op.or]: [{ esc_effective_to: null }, { esc_effective_to: { [Op.gte]: from } }],
    },
    order: [["esc_effective_from", "DESC"]],
    transaction,
  });

const loadConfigItems = async (escId, transaction) => {
  const rows = await ConfigItem.findAll({
    where: { escd_esc_id: escId },
    include: [{
      model: Master, as: "payrollComponent", required: true,
      attributes: ["pcm_id", "pcm_code", "pcm_name", "pcm_display_order"],
    }],
    transaction,
  });
  return rows
    .map((r) => ({
      escdId: r.escd_id,
      pcmId: r.escd_pcm_id,
      code: r.payrollComponent.pcm_code,
      name: r.payrollComponent.pcm_name,
      order: r.payrollComponent.pcm_display_order,
      type: up(r.escd_component_type),
      calcType: up(r.escd_calculation_type),
      base: r.escd_calculation_base ? up(r.escd_calculation_base) : null,
      value: Number(r.escd_value),
      monthly: Number(r.escd_monthly_amount),
      annual: Number(r.escd_annual_amount),
    }))
    .sort((a, b) => a.order - b.order || a.escdId - b.escdId);
};

const configToApi = (config, items) => {
  if (!config) return null;
  const earnings = round2(items.filter((i) => i.type === "EARNING").reduce((s, i) => s + i.monthly, 0));
  const deductions = round2(items.filter((i) => i.type === "DEDUCTION").reduce((s, i) => s + i.monthly, 0));
  return {
    esc_id: config.esc_id,
    emp_id: config.esc_emp_id,
    annual_ctc: Number(config.esc_annual_ctc),
    monthly_ctc: Number(config.esc_monthly_ctc),
    effective_from: config.esc_effective_from,
    effective_to: config.esc_effective_to,
    is_current: config.esc_is_current,
    remarks: config.esc_remarks,
    components: items.map((i) => ({
      escd_id: i.escdId,
      pcm_id: i.pcmId,
      code: i.code,
      name: i.name,
      type: i.type,
      calculation_type: i.calcType,
      calculation_base: i.base,
      value: i.value,
      monthly_amount: i.monthly,
      annual_amount: i.annual,
    })),
    totals: {
      earnings_monthly: earnings,
      deductions_monthly: deductions,
      net_monthly: round2(earnings - deductions),
    },
  };
};

/* ================================================================== */
/* Attendance + leaves                                                */
/* ================================================================== */

// Live attendance from monthly_attendance + approved leave_requests
const computeAttendance = async ({ prId, empId, from, to, totalDays }, transaction) => {
  const rows = await sequelize.query(
    `SELECT CAST(ma.attendance_date AS TEXT) AS date,
            LOWER(TRIM(COALESCE(ast.status_name, ''))) AS status,
            CAST(EXTRACT(ISODOW FROM ma.attendance_date) AS INTEGER) AS dow
       FROM public.monthly_attendance ma
       LEFT JOIN public.attendence_status ast ON ast.id = ma.status_id
      WHERE TRIM(ma.emp_id) = :empId AND ma.attendance_date BETWEEN :from AND :to
      ORDER BY ma.attendance_date`,
    { replacements: { empId, from, to }, type: QueryTypes.SELECT, transaction }
  );

  const leaves = await sequelize.query(
    `SELECT CAST(lr.lr_from_date AS TEXT) AS from_date,
            CAST(lr.lr_to_date AS TEXT) AS to_date,
            lt.lt_is_paid AS is_paid
       FROM public.leave_requests lr
       JOIN public.leave_types lt ON lt.lt_leave_type_id = lr.lr_leave_type_id
       JOIN public.leave_status ls ON ls.ls_leave_status_id = lr.lr_status_id
      WHERE lr.lr_pr_id = :prId
        AND LOWER(TRIM(ls.ls_leave_status_name)) = 'approved'
        AND lr.lr_cancelled_at IS NULL
        AND lr.lr_from_date <= :to AND lr.lr_to_date >= :from
      ORDER BY lr.lr_from_date`,
    { replacements: { prId, from, to }, type: QueryTypes.SELECT, transaction }
  );

  let weeklyOff = 0, holiday = 0, worked = 0, satHalf = 0, otherHalf = 0, paidLeave = 0, unpaidLeave = 0;
  const records = rows.map((r) => {
    let counted = r.status || "unknown";
    if (r.status === "weekly off") weeklyOff++;
    else if (r.status === "holiday") holiday++;
    else if (r.status === "present" || r.status === "working") worked++;
    else if (r.status === "half day") r.dow === 6 ? satHalf++ : otherHalf++;
    else if (r.status === "leave") {
      const cover = leaves.find((l) => l.from_date <= r.date && l.to_date >= r.date);
      if (cover && cover.is_paid) { paidLeave++; counted = "paid leave"; }
      else { unpaidLeave++; counted = "unpaid leave"; }
    }
    return { date: r.date, day: DAY_NAMES[r.dow], status: r.status, counted_as: counted };
  });
  worked += Math.floor(satHalf / 2) + (otherHalf + (satHalf % 2)) * 0.5;

  const summary = makeSummary({
    totalDays, weeklyOffDays: weeklyOff, holidayDays: holiday, workedDays: round2(worked),
    paidLeaveDays: paidLeave, unpaidLeaveDays: unpaidLeave, absentDays: null,
  });
  summary.recordCount = rows.length;

  const recordedDates = new Set(rows.map((r) => r.date));
  const missingDates = [];
  for (let d = 1; d <= totalDays; d++) {
    const date = `${from.slice(0, 8)}${pad2(d)}`;
    if (!recordedDates.has(date)) missingDates.push(date);
  }

  return { summary, records, leaves, missingDates };
};

// Builds a consistent day summary. absentDays = null -> derived from the rest.
const makeSummary = ({ totalDays, weeklyOffDays, holidayDays, workedDays, paidLeaveDays, unpaidLeaveDays, absentDays }) => {
  const workingDays = Math.max(round2(totalDays - weeklyOffDays - holidayDays), 0);
  const absent = absentDays === null
    ? Math.max(round2(workingDays - workedDays - paidLeaveDays - unpaidLeaveDays), 0)
    : absentDays;
  return {
    totalDays, weeklyOffDays, holidayDays, workingDays, workedDays,
    paidLeaveDays, unpaidLeaveDays, absentDays: absent,
    paidDays: round2(workedDays + paidLeaveDays),
    lopDays: round2(unpaidLeaveDays + absent),
  };
};

const summaryFromPayroll = (p) =>
  makeSummary({
    totalDays: Number(p.mp_total_days),
    weeklyOffDays: Number(p.mp_weekly_off_days),
    holidayDays: Number(p.mp_holiday_days),
    workedDays: Number(p.mp_actual_worked_days),
    paidLeaveDays: Number(p.mp_paid_leave_days),
    unpaidLeaveDays: Number(p.mp_unpaid_leave_days),
    absentDays: Number(p.mp_absent_days),
  });

// Manual correction of days (edit API)
const applyAttendanceOverride = (base, o) => {
  if (!o || typeof o !== "object") throw new ApiError(400, "attendance must be an object");
  const pick = (key, current) => (o[key] !== undefined ? parseNum(o[key], `attendance.${key}`, { min: 0 }) : current);
  const s = makeSummary({
    totalDays: base.totalDays,
    weeklyOffDays: pick("weekly_off_days", base.weeklyOffDays),
    holidayDays: pick("holiday_days", base.holidayDays),
    workedDays: pick("worked_days", base.workedDays),
    paidLeaveDays: pick("paid_leave_days", base.paidLeaveDays),
    unpaidLeaveDays: pick("unpaid_leave_days", base.unpaidLeaveDays),
    absentDays: o.absent_days !== undefined ? parseNum(o.absent_days, "attendance.absent_days", { min: 0 }) : null,
  });
  const used = round2(s.workedDays + s.paidLeaveDays + s.unpaidLeaveDays + s.absentDays);
  if (used > s.workingDays + 0.001)
    throw new ApiError(400, `worked + paid leave + unpaid leave + absent (${used}) cannot exceed working days (${s.workingDays})`);
  return s;
};

const summaryToApi = (s) => ({
  total_days: s.totalDays,
  weekly_off_days: s.weeklyOffDays,
  holiday_days: s.holidayDays,
  working_days: s.workingDays,
  worked_days: s.workedDays,
  paid_leave_days: s.paidLeaveDays,
  unpaid_leave_days: s.unpaidLeaveDays,
  absent_days: s.absentDays,
  paid_days: s.paidDays,
  lop_days: s.lopDays,
  ...(s.recordCount !== undefined ? { attendance_records_found: s.recordCount } : {}),
});

/* ================================================================== */
/* Payroll lines                                                      */
/* ================================================================== */

// manual = Map(code -> { adjustment, remarks }) keeps HR corrections on salary lines
const buildRegularLines = (items, monthlyCtc, att, manual = new Map()) => {
  const factor =
    att.workingDays > 0
      ? Math.min(1, att.paidDays / att.workingDays)
      : 1;

  const prorateNote =
    factor < 1
      ? `Prorated ${att.paidDays}/${att.workingDays} paid days`
      : null;

  return items.map((item) => {
    const configuredAmount = round2(Number(item.monthly || 0));

    // The salary configuration has already calculated the percentage
    // or applied the override. Use its final monthly amount.
    const calculatedAmount = round2(configuredAmount * factor);

    const correction = manual.get(item.code) || {};
    const manualAdjustment = round2(Number(correction.adjustment || 0));

    const finalAmount = round2(calculatedAmount + manualAdjustment);

    if (finalAmount < 0) {
      throw new ApiError(
        400,
        `${item.code}: final amount cannot be negative`
      );
    }

    return {
      mpd_pcm_id: item.pcmId,
      mpd_component_code: item.code,
      mpd_component_name: item.name,
      mpd_component_type: item.type,
      mpd_calculation_type: item.calcType,

      mpd_configured_amount: configuredAmount,
      mpd_calculated_amount: calculatedAmount,
      mpd_adjustment_amount: manualAdjustment,
      mpd_final_amount: finalAmount,

      mpd_remarks: hasVal(correction.remarks)
        ? correction.remarks
        : prorateNote,

      mpd_esa_id: null,
    };
  });
};

// adjustment_component_map is optional: if the table is missing, adjustments use ADJ_<TYPE> codes
const loadAdjustmentMap = async (transaction) => {
  const [check] = await sequelize.query(
    `SELECT to_regclass('public.adjustment_component_map') IS NOT NULL AS exists`,
    { type: QueryTypes.SELECT, transaction }
  );
  if (!check || !check.exists) return new Map();

  const rows = await sequelize.query(
    `SELECT acm.acm_adjustment_type, acm.acm_pcm_id, pcm.pcm_code, pcm.pcm_name
       FROM adjustment_component_map acm
       LEFT JOIN payroll_component_master pcm ON pcm.pcm_id = acm.acm_pcm_id
      WHERE acm.acm_is_active = TRUE`,
    { type: QueryTypes.SELECT, transaction }
  );
  return new Map(rows.map((r) => [up(r.acm_adjustment_type), r]));
};

const adjustmentToLine = (a, acmMap) => {
  const adjType = hasVal(a.esa_adjustment_type)
    ? up(a.esa_adjustment_type)
    : up(a.componentType?.pct_name) === "EARNING"
      ? "OTHER_EARNING"
      : "OTHER_DEDUCTION";

  const m = acmMap.get(adjType);
  const amount = round2(a.esa_balance_amount);

  return {
    mpd_pcm_id: m ? m.acm_pcm_id : null,
    mpd_component_code:
      (m && m.pcm_code) || `ADJ_${adjType}`.slice(0, 30),
    mpd_component_name:
      (m && m.pcm_name) || titleCase(adjType),
    mpd_component_type: up(
      a.componentType ? a.componentType.pct_name : ""
    ),
    mpd_calculation_type: null,
    mpd_configured_amount: amount,
    mpd_calculated_amount: amount,
    mpd_adjustment_amount: 0,
    mpd_final_amount: amount,
    mpd_remarks: a.esa_reason,
    mpd_esa_id: a.esa_id,
  };
};


const adjustmentToApi = (a) => {
  const nature = a.componentType
    ? up(a.componentType.pct_name)
    : null;

  const adjustmentType = a.esa_adjustment_type || null;

  return {
    esa_id: a.esa_id,
    adjustment_type: adjustmentType,
    name: adjustmentType
      ? titleCase(adjustmentType)
      : nature
        ? titleCase(nature)
        : "Adjustment",
    nature,
    amount: Number(a.esa_amount),
    applied_amount: Number(a.esa_applied_amount),
    balance_amount: Number(a.esa_balance_amount),
    status: a.esa_status,
    reason: a.esa_reason,
    remarks: a.esa_remarks,
    mp_id: a.esa_mp_id,
  };
};


const adjInclude = [{ model: Type, as: "componentType", attributes: ["pct_id", "pct_name"] }];

// Adjustments that can go into a payroll: PENDING, balance > 0, same emp/month, not taken by another payroll
const freeAdjustmentWhere = (prId, month, year, mpId = null) => ({
  esa_pr_id: prId,
  esa_payroll_month: month,
  esa_payroll_year: year,
  esa_status: "PENDING",
  esa_balance_amount: { [Op.gt]: 0 },
  [Op.or]: [{ esa_mp_id: null }, ...(mpId ? [{ esa_mp_id: mpId }] : [])],
});

const loadAdjustmentsByIds = async (ids, prId, month, year, mpId, transaction) => {
  if (!ids.length) return [];
  const rows = await Adjustment.findAll({
    where: { ...freeAdjustmentWhere(prId, month, year, mpId), esa_id: { [Op.in]: ids } },
    include: adjInclude,
    order: [["esa_id", "ASC"]],
    transaction,
    lock: { level: transaction.LOCK.UPDATE, of: Adjustment },
  });
  const found = rows.map((r) => r.esa_id);
  const missing = ids.filter((id) => !found.includes(id));
  if (missing.length)
    throw new ApiError(400,
      `Adjustment(s) ${missing.join(", ")} cannot be used: must be PENDING, for this employee and month, and not in another payroll`);
  rows.forEach((r) => {
    const nature = up(r.componentType ? r.componentType.pct_name : "");
    if (!["EARNING", "DEDUCTION"].includes(nature))
      throw new ApiError(400, `Adjustment ${r.esa_id}: component type must be Earning or Deduction`);
  });
  return rows;
};

// Inserts new rows into employee_salary_adjustment (create / edit "new_adjustments")


const createAdjustments = async (
  list,
  { prId, month, year, userId },
  transaction
) => {
  if (list === undefined) return [];

  if (!Array.isArray(list)) {
    throw new ApiError(400, "new_adjustments must be an array");
  }

  const ids = [];

  for (const [i, a] of list.entries()) {
    const name = `new_adjustments[${i}]`;

    if (!a || typeof a !== "object" || Array.isArray(a)) {
      throw new ApiError(400, `${name} must be an object`);
    }

    const pctId = parseId(a.pct_id, `${name}.pct_id`);
    const amount = parseNum(a.amount, `${name}.amount`);

    if (amount <= 0) {
      throw new ApiError(400, `${name}.amount must be greater than 0`);
    }

    // Get Earning / Deduction nature from pct_id
    const type = await Type.findByPk(pctId, { transaction });

    if (!type) {
      throw new ApiError(400, `${name}.pct_id ${pctId} not found`);
    }

    const componentNature = up(type.pct_name);

    if (!["EARNING", "DEDUCTION"].includes(componentNature)) {
      throw new ApiError(
        400,
        `${name}.pct_id must be an Earning or Deduction type`
      );
    }

    // adjustment_type is optional
    let adjType = hasVal(a.adjustment_type)
      ? up(a.adjustment_type).replace(/\s+/g, "_")
      : null;

    // Accept Earning / Deduction as aliases
    if (adjType === "EARNING") adjType = "OTHER_EARNING";
    if (adjType === "DEDUCTION") adjType = "OTHER_DEDUCTION";

    // Validate only when adjustment_type is provided
    if (
      adjType &&
      !Object.prototype.hasOwnProperty.call(ADJUSTMENT_TYPES, adjType)
    ) {
      throw new ApiError(
        400,
        `${name}.adjustment_type must be one of: ${Object.keys(
          ADJUSTMENT_TYPES
        ).join(", ")}`
      );
    }

    // Check adjustment category against component nature
    if (adjType) {
      const expectedNature = ADJUSTMENT_TYPES[adjType];

      if (
        expectedNature &&
        expectedNature !== componentNature
      ) {
        throw new ApiError(
          400,
          `${name}: ${adjType} must use a ${expectedNature} component`
        );
      }
    }

    // Automatically assign category if adjustment_type is omitted
    if (!adjType) {
      adjType =
        componentNature === "EARNING"
          ? "OTHER_EARNING"
          : "OTHER_DEDUCTION";
    }

    const row = await Adjustment.create(
      {
        esa_pr_id: prId,
        esa_adjustment_type: adjType,
        esa_pct_id: pctId,
        esa_amount: amount,
        esa_applied_amount: 0,
        esa_balance_amount: amount,
        esa_payroll_month: month,
        esa_payroll_year: year,
        esa_status: "PENDING",
        esa_reason: hasVal(a.reason)
          ? String(a.reason).trim()
          : null,
        esa_remarks: hasVal(a.remarks)
          ? String(a.remarks).trim()
          : null,
        esa_created_by: userId,
      },
      { transaction }
    );

    ids.push(row.esa_id);
  }

  return ids;
};



const computeTotals = (lines) => {
  let earnings = 0;
  let deductions = 0;

  lines.forEach((line) => {
    const amount = Number(line.mpd_final_amount || 0);
    const type = up(line.mpd_component_type);

    if (type === "EARNING") {
      earnings += amount;
    } else if (type === "DEDUCTION") {
      deductions += amount;
    }
  });

  earnings = round2(earnings);
  deductions = round2(deductions);

  return {
    earnings,
    deductions,
    gross: earnings,
    net: Math.max(0, round2(earnings - deductions)),
  };
};

// Same lookup as the existing payroll controller: active account, latest first
const loadBank = async (prId, transaction) => {
  const bank = await db.BankAccount.findOne({
    where: { pr_id: prId, ba_is_active: true },
    order: [["ba_id", "DESC"]],
    transaction,
  });
  return bank ? bank.toJSON() : null;
};

const headerValues = ({ config, att, totals, bank, period }) => ({
  mp_esc_id: config.esc_id,
  mp_from_date: period.from,
  mp_to_date: period.to,
  mp_payroll_run_date: new Date(),
  mp_total_days: period.totalDays,
  mp_weekly_off_days: att.weeklyOffDays,
  mp_holiday_days: att.holidayDays,
  mp_working_days: att.workingDays,
  mp_actual_worked_days: att.workedDays,
  mp_absent_days: att.absentDays,
  mp_paid_leave_days: att.paidLeaveDays,
  mp_unpaid_leave_days: att.unpaidLeaveDays,
  mp_paid_days: att.paidDays,
  mp_lop_days: att.lopDays,
  mp_annual_ctc: Number(config.esc_annual_ctc),
  mp_monthly_ctc: Number(config.esc_monthly_ctc),
  mp_total_earnings: totals.earnings,
  mp_total_deductions: totals.deductions,
  mp_gross_salary: totals.gross,
  mp_net_salary: totals.net,
  mp_bank_account_id: bank ? bank.ba_id : null,
  mp_bank_name: bank ? bank.ba_bank_name : null,
  mp_account_holder_name: bank ? bank.ba_account_holder_name : null,
  mp_account_number: bank ? payrollCrypto.encrypt(bank.ba_account_number) : null,
  mp_ifsc_code: bank ? bank.ba_ifsc_code : null,
  mp_branch_name: bank ? bank.ba_branch_name : null,
});

// Link chosen adjustments to this payroll, unlink the ones that were removed
const linkAdjustments = async (mpId, esaIds, userId, transaction) => {
  const stamp = { esa_updated_by: userId, esa_updated_at: new Date() };
  await Adjustment.update(
    { esa_mp_id: null, ...stamp },
    {
      where: {
        esa_mp_id: mpId,
        esa_status: "PENDING",
        ...(esaIds.length ? { esa_id: { [Op.notIn]: esaIds } } : {}),
      },
      transaction,
    }
  );
  if (esaIds.length)
    await Adjustment.update({ esa_mp_id: mpId, ...stamp }, { where: { esa_id: { [Op.in]: esaIds } }, transaction });
};

// "lines" input -> Map(code -> {adjustment, remarks}); line can be identified by code or mpd_id
const mergeLineEdits = (manual, edits, existingLines) => {
  if (edits === undefined) return manual;
  if (!Array.isArray(edits)) throw new ApiError(400, "lines must be an array");
  edits.forEach((e, i) => {
    let code = hasVal(e.code) ? up(e.code) : null;
    if (!code && hasVal(e.mpd_id)) {
      const l = existingLines.find((x) => x.mpd_id === parseId(e.mpd_id, `lines[${i}].mpd_id`));
      if (!l) throw new ApiError(404, `lines[${i}]: mpd_id ${e.mpd_id} not found in this payroll`);
      if (l.mpd_esa_id) throw new ApiError(409, `lines[${i}]: adjustment lines cannot be edited here, remove or re-add the adjustment`);
      code = up(l.mpd_component_code);
    }
    if (!code) throw new ApiError(400, `lines[${i}]: send code or mpd_id`);
    const cur = manual.get(code) || { adjustment: 0, remarks: null };
    if (e.adjustment_amount !== undefined) cur.adjustment = parseNum(e.adjustment_amount, `lines[${i}].adjustment_amount`);
    if (e.remarks !== undefined) cur.remarks = hasVal(e.remarks) ? String(e.remarks).trim() : null;
    manual.set(code, cur);
  });
  return manual;
};

/* ================================================================== */
/* Read helpers                                                       */
/* ================================================================== */

const loadEmployee = async (prId) => {
  const employee = await Personal.findByPk(prId);
  if (!employee) throw new ApiError(404, "Employee not found");
  const org = await db.Organizations.findOne({
    where: { pr_id: prId, or_emp_id: { [Op.ne]: null } },
    order: [["or_id", "DESC"]],
  });
  return { employee, empId: org && org.or_emp_id ? String(org.or_emp_id).trim() : null };
};

const payrollToApi = async (payroll) => {
  const details = await Detail.findAll({ where: { mpd_mp_id: payroll.mp_id }, order: [["mpd_id", "ASC"]] });
  const status = await Status.findByPk(payroll.mp_ps_status, { attributes: ["ps_code"] });
  const h = payroll.toJSON();
  h.mp_account_number = h.mp_account_number ? payrollCrypto.mask(h.mp_account_number) : null;
  const lines = details.map((d) => d.toJSON());
  const isAdj = (l) => l.mpd_esa_id !== null;
  return {
    header: { ...h, status_code: status ? status.ps_code : null },
    salary_lines: {
      earnings: lines.filter((l) => !isAdj(l) && up(l.mpd_component_type) === "EARNING"),
      deductions: lines.filter((l) => !isAdj(l) && up(l.mpd_component_type) === "DEDUCTION"),
    },
    adjustment_lines: lines.filter(isAdj),
    totals: {
      total_earnings: Number(h.mp_total_earnings),
      total_deductions: Number(h.mp_total_deductions),
      gross_salary: Number(h.mp_gross_salary),
      net_salary: Number(h.mp_net_salary),
    },
  };
};

/* ================================================================== */
/* 1. FETCH employee month                                            */
/*    GET /api/employee-monthly-payroll/employee?pr_id=&month=&year=  */
/* ================================================================== */
exports.getEmployeeMonth = async (req, res) => {
  try {
    const prId = parseId(req.query.pr_id, "pr_id");
    const month = parseMonth(req.query.month);
    const year = parseYear(req.query.year);
    const period = buildPeriod(year, month);
    const monthEnded = period.to < todayIst();

    const { employee, empId } = await loadEmployee(prId);
    const statuses = await loadStatuses();
    const payroll = await findActivePayroll(prId, year, month, statuses);

    // Salary configuration: the one used by the payroll, else the one covering the month
    const config = payroll && payroll.mp_esc_id
      ? await Config.findByPk(payroll.mp_esc_id)
      : await findConfigForMonth(prId, period.from, period.to);
    const items = config ? await loadConfigItems(config.esc_id) : [];

    // Live attendance (day-wise records + leaves) always shown for reference
    const attEmpId = config ? String(config.esc_emp_id).trim() : empId;
    const live = attEmpId
      ? await computeAttendance({ prId, empId: attEmpId, ...period })
      : null;

    const adjustmentRows = await Adjustment.findAll({
      where: { esa_pr_id: prId, esa_payroll_month: month, esa_payroll_year: year },
      include: adjInclude,
      order: [["esa_id", "ASC"]],
    });
    const adjustments = adjustmentRows.map(adjustmentToApi);

    const base = {
      success: true,
      period: { year, month, ...period, month_ended: monthEnded },
      employee: { ...employee.toJSON(), emp_id: empId },
      salary_configuration: configToApi(config, items),
    };

    if (payroll) {
      const stored = summaryFromPayroll(payroll);
      return res.status(200).json({
        ...base,
        payroll_generated: true,
        source: "MONTHLY_PAYROLL",
        message: "Payroll found for this month",
        attendance: {
          used_in_payroll: summaryToApi(stored),
          live_now: live ? summaryToApi(live.summary) : null,
          changed_since_payroll: live
            ? live.summary.paidDays !== stored.paidDays || live.summary.lopDays !== stored.lopDays
            : false,
          missing_dates: live ? live.missingDates : [],
          approved_leaves: live ? live.leaves : [],
        },
        adjustments: {
          in_this_payroll: adjustments.filter((a) => a.mp_id === payroll.mp_id),
          available_to_add: adjustments.filter((a) => a.status === "PENDING" && a.mp_id === null && a.balance_amount > 0),
          others: adjustments.filter((a) => a.mp_id !== payroll.mp_id && !(a.status === "PENDING" && a.mp_id === null)),
        },
        payroll: await payrollToApi(payroll),
      });
    }

    // Not generated: build everything from source tables + a preview
    let preview = null;
    const warnings = [];
    if (!config) warnings.push("No salary configuration covers this month");
    else if (!items.length) warnings.push("Salary configuration has no components");
    if (!live) warnings.push("No emp_id found, attendance cannot be read");
    else if (live.summary.recordCount === 0) warnings.push("No attendance records found for this month");
    if (!monthEnded) warnings.push("Month has not ended yet, payroll cannot be created");

    const pending = adjustmentRows.filter((a) => a.esa_status === "PENDING" && a.esa_mp_id === null && Number(a.esa_balance_amount) > 0);

    if (config && items.length && live) {
      const acmMap = await loadAdjustmentMap();
      const lines = [
        ...buildRegularLines(items, Number(config.esc_monthly_ctc), live.summary),
        ...pending.map((a) => adjustmentToLine(a, acmMap)),
      ];
      preview = { note: "Preview only, nothing saved. Includes all pending adjustments", lines, totals: computeTotals(lines) };
    }

    return res.status(200).json({
      ...base,
      payroll_generated: false,
      source: "SOURCE_TABLES",
      message: "Payroll not generated yet",
      can_create: monthEnded && !!config && items.length > 0 && !!live && live.summary.recordCount > 0,
      warnings,
      attendance: live
        ? { summary: summaryToApi(live.summary), missing_dates: live.missingDates, approved_leaves: live.leaves }
        : null,
      adjustments: {
        available_to_add: pending.map(adjustmentToApi),
        others: adjustments.filter((a) => !pending.some((p) => p.esa_id === a.esa_id)),
      },
      preview,
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch employee monthly payroll");
  }
};

/* ================================================================== */
/* 2. CREATE                                                          */
/*    POST /api/employee-monthly-payroll                              */
/* ================================================================== */
exports.create = async (req, res) => {
  try {
    const prId = parseId(req.body.pr_id, "pr_id");
    const month = parseMonth(req.body.month);
    const year = parseYear(req.body.year);
    const createdBy = parseId(req.body.created_by, "created_by");
    const esaIds = parseIdList(req.body.esa_ids, "esa_ids"); // undefined = all pending, [] = none
    const remarks = hasVal(req.body.remarks) ? String(req.body.remarks).trim() : null;
    const period = buildPeriod(year, month);

    if (period.to >= todayIst()) throw new ApiError(400, "Payroll can be created only after the month has ended");

    let mpId;
    const warnings = [];

    await sequelize.transaction(async (t) => {
      const statuses = await loadStatuses(t);
      const existing = await findActivePayroll(prId, year, month, statuses, t, true);
      if (existing) throw new ApiError(409, `Payroll already exists for this month (mp_id ${existing.mp_id}). Use the edit API`);

      const employee = await Personal.findByPk(prId, { transaction: t });
      if (!employee) throw new ApiError(404, "Employee not found");

      const config = await findConfigForMonth(prId, period.from, period.to, t);
      if (!config) throw new ApiError(422, "Salary is not configured for this month");
      const items = await loadConfigItems(config.esc_id, t);
      if (!items.length) throw new ApiError(422, "Salary configuration has no components");

      const live = await computeAttendance({ prId, empId: String(config.esc_emp_id).trim(), ...period }, t);
      if (live.summary.recordCount === 0) throw new ApiError(422, "No attendance records found for this month");
      let att = live.summary;
      if (req.body.attendance !== undefined) att = applyAttendanceOverride(att, req.body.attendance);

      // optional adjustments
      const newIds = await createAdjustments(req.body.new_adjustments, { prId, month, year, userId: createdBy }, t);
      let pickIds;
      if (esaIds === undefined) {
        const free = await Adjustment.findAll({
          where: freeAdjustmentWhere(prId, month, year), attributes: ["esa_id"], transaction: t,
        });
        pickIds = free.map((a) => a.esa_id); // includes the new ones
      } else {
        pickIds = [...new Set([...esaIds, ...newIds])];
      }
      const adjRows = await loadAdjustmentsByIds(pickIds, prId, month, year, null, t);
      const acmMap = await loadAdjustmentMap(t);

      const manual = mergeLineEdits(new Map(), req.body.lines, []);
      const lines = [
        ...buildRegularLines(items, Number(config.esc_monthly_ctc), att, manual),
        ...adjRows.map((a) => adjustmentToLine(a, acmMap)),
      ];
      const totals = computeTotals(lines);

      const bank = await loadBank(prId, t);
      if (!bank) warnings.push("No bank account found for this employee");
      if (att.lopDays > 0) warnings.push(`${att.lopDays} loss of pay day(s) applied`);
      if (totals.gross > 0 && totals.net === 0) warnings.push("Deductions are equal to or more than earnings; net is 0");

      const payroll = await Payroll.create(
        {
          ...headerValues({ config, att, totals, bank, period }),
          mp_pr_id: prId,
          mp_year: year,
          mp_month: month,
          mp_ps_status: statuses.DRAFT,
          mp_payment_status: "PENDING",
          mp_remarks: remarks,
          mp_created_by: createdBy,
        },
        { transaction: t }
      );
      await Detail.bulkCreate(lines.map((l) => ({ ...l, mpd_mp_id: payroll.mp_id })), { transaction: t });
      await linkAdjustments(payroll.mp_id, adjRows.map((a) => a.esa_id), createdBy, t);
      mpId = payroll.mp_id;
    });

    const payroll = await Payroll.findByPk(mpId);
    return res.status(201).json({
      success: true,
      message: "Monthly payroll created (DRAFT)",
      warnings,
      data: await payrollToApi(payroll),
    });
  } catch (error) {
    return sendError(res, error, "Failed to create monthly payroll");
  }
};

/* ================================================================== */
/* 3. EDIT (DRAFT only)                                               */
/*    PUT /api/employee-monthly-payroll/:id                           */
/* ================================================================== */
exports.update = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const updatedBy = parseId(req.body.updated_by, "updated_by");
    const addIds = parseIdList(req.body.add_esa_ids, "add_esa_ids") || [];
    const removeIds = parseIdList(req.body.remove_esa_ids, "remove_esa_ids") || [];
    const keys = ["remarks", "recalculate", "attendance", "lines", "add_esa_ids", "remove_esa_ids", "new_adjustments"];
    if (!keys.some((k) => req.body[k] !== undefined))
      throw new ApiError(400, `Send at least one of: ${keys.join(", ")}`);

    const warnings = [];

    await sequelize.transaction(async (t) => {
      const statuses = await loadStatuses(t);
      const payroll = await Payroll.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!payroll) throw new ApiError(404, "Payroll not found");
      if (payroll.mp_ps_status !== statuses.DRAFT) throw new ApiError(409, "Only DRAFT payroll can be edited");

      const prId = payroll.mp_pr_id;
      const month = payroll.mp_month;
      const year = payroll.mp_year;
      const period = buildPeriod(year, month);
      const recalc = req.body.recalculate === true;

      // salary configuration: fresh on recalculate, else the one stored on the payroll
      const config = recalc || !payroll.mp_esc_id
        ? await findConfigForMonth(prId, period.from, period.to, t)
        : await Config.findByPk(payroll.mp_esc_id, { transaction: t });
      if (!config) throw new ApiError(422, "Salary is not configured for this month");
      const items = await loadConfigItems(config.esc_id, t);
      if (!items.length) throw new ApiError(422, "Salary configuration has no components");

      // attendance: live on recalculate, else stored; then manual override if sent
      let att;
      if (recalc) {
        const live = await computeAttendance({ prId, empId: String(config.esc_emp_id).trim(), ...period }, t);
        if (live.summary.recordCount === 0) throw new ApiError(422, "No attendance records found for this month");
        att = live.summary;
      } else {
        att = summaryFromPayroll(payroll);
      }
      if (req.body.attendance !== undefined) att = applyAttendanceOverride(att, req.body.attendance);

      // existing lines: keep manual corrections on salary lines
      const existing = (await Detail.findAll({ where: { mpd_mp_id: id }, transaction: t })).map((d) => d.toJSON());
      const manual = new Map();
      if (req.body.reset_manual !== true) {
        existing
          .filter((l) => l.mpd_esa_id === null && (Number(l.mpd_adjustment_amount) !== 0))
          .forEach((l) => manual.set(up(l.mpd_component_code), {
            adjustment: Number(l.mpd_adjustment_amount), remarks: l.mpd_remarks,
          }));
      }
      mergeLineEdits(manual, req.body.lines, existing);

      // adjustments: current - removed + added + newly created
      const newIds = await createAdjustments(req.body.new_adjustments, { prId, month, year, userId: updatedBy }, t);
      const currentIds = existing.filter((l) => l.mpd_esa_id !== null).map((l) => l.mpd_esa_id);
      const finalIds = [...new Set([...currentIds.filter((x) => !removeIds.includes(x)), ...addIds, ...newIds])];
      const adjRows = await loadAdjustmentsByIds(finalIds, prId, month, year, id, t);
      const acmMap = await loadAdjustmentMap(t);

      const lines = [
        ...buildRegularLines(items, Number(config.esc_monthly_ctc), att, manual),
        ...adjRows.map((a) => adjustmentToLine(a, acmMap)),
      ];
      const totals = computeTotals(lines);
      const bank = await loadBank(prId, t);
      if (!bank) warnings.push("No bank account found for this employee");
      if (totals.gross > 0 && totals.net === 0) warnings.push("Deductions are equal to or more than earnings; net is 0");

      await Detail.destroy({ where: { mpd_mp_id: id }, transaction: t });
      await Detail.bulkCreate(lines.map((l) => ({ ...l, mpd_mp_id: id })), { transaction: t });
      await linkAdjustments(id, adjRows.map((a) => a.esa_id), updatedBy, t);

      await payroll.update(
        {
          ...headerValues({ config, att, totals, bank, period }),
          ...(req.body.remarks !== undefined
            ? { mp_remarks: hasVal(req.body.remarks) ? String(req.body.remarks).trim() : null }
            : {}),
          mp_updated_by: updatedBy,
          mp_updated_at: new Date(),
        },
        { transaction: t }
      );
    });

    const payroll = await Payroll.findByPk(id);
    return res.status(200).json({ success: true, message: "Monthly payroll updated", warnings, data: await payrollToApi(payroll) });
  } catch (error) {
    return sendError(res, error, "Failed to update monthly payroll");
  }
};

/* ================================================================== */
/* 4. GET BY ID   GET /api/employee-monthly-payroll/:id               */
/* ================================================================== */
exports.getById = async (req, res) => {
  try {
    const payroll = await Payroll.findByPk(parseId(req.params.id, "id"));
    if (!payroll) return res.status(404).json({ success: false, message: "Payroll not found" });

    const config = payroll.mp_esc_id ? await Config.findByPk(payroll.mp_esc_id) : null;
    const items = config ? await loadConfigItems(config.esc_id) : [];
    const adjustments = await Adjustment.findAll({ where: { esa_mp_id: payroll.mp_id }, include: adjInclude });

    return res.status(200).json({
      success: true,
      data: {
        ...(await payrollToApi(payroll)),
        attendance: summaryToApi(summaryFromPayroll(payroll)),
        salary_configuration: configToApi(config, items),
        linked_adjustments: adjustments.map(adjustmentToApi),
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll");
  }
};