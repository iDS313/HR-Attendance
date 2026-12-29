const { Op, QueryTypes, fn, col } = require("sequelize");
const fs = require("fs");
const path = require("path");
const db = require("../models");
const payrollCrypto = require("../utils/payrollCrypto");
const buildPayrollSlipPdf = require("../utils/payrollSlipPdf");
const { withIstApiResponses } = require("../utils/istApiSerialization");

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
const BankAccount = db.BankAccount;
const Organizations = db.Organizations;
const SalarySlips = db.SalarySlips;
const SalarySlipFiles = db.SalarySlipFiles;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const PAYMENT_STATUSES = ["PENDING", "PAID", "FAILED"];
const MAX_AMOUNT = 999999999999.99;
const YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MONTHLY_CONFIG_REQUIRED_MESSAGE =
  "First, configure the Monthly Salary Configuration, then generate the payroll.";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const up = (v) => String(v).trim().toUpperCase();
const hasVal = (v) => v !== undefined && v !== null && v !== "";
const pad2 = (n) => String(n).padStart(2, "0");
const titleCase = (code) =>
  code
    .toLowerCase()
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

const todayIst = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const isValidYmd = (value) => {
  if (typeof value !== "string" || !YMD_REGEX.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

const parsePayrollRunDate = (value) => {
  if (!hasVal(value)) {
    throw new ApiError(400, "mp_payroll_run_date is required");
  }

  if (!isValidYmd(value)) {
    throw new ApiError(
      400,
      "mp_payroll_run_date must be a valid date in YYYY-MM-DD format"
    );
  }

  return value;
};

const parseId = (value, name) => {
  const n = parseInt(value, 10);
  if (isNaN(n) || n <= 0) throw new ApiError(400, `${name} is required and must be a valid id`);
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

const parseMonth = (value) => {
  const n = parseInt(value, 10);
  if (isNaN(n) || n < 1 || n > 12) throw new ApiError(400, "month must be between 1 and 12");
  return n;
};

const parseYear = (value) => {
  const n = parseInt(value, 10);
  if (isNaN(n) || n < 2000 || n > 2100) throw new ApiError(400, "year must be between 2000 and 2100");
  return n;
};

const buildPeriod = (year, month) => {
  const totalDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    from: `${year}-${pad2(month)}-01`,
    to: `${year}-${pad2(month)}-${pad2(totalDays)}`,
    totalDays,
  };
};

const sendError = (res, error, fallbackMessage) => {
  if (error instanceof ApiError) {
    return res.status(error.status).json({ success: false, message: error.message });
  }

  console.error(fallbackMessage, error);

  if (error.name === "SequelizeUniqueConstraintError") {
    return res.status(409).json({
      success: false,
      message: "A payroll already exists for this employee and month",
    });
  }

  if (error.name === "SequelizeForeignKeyConstraintError") {
    return res.status(400).json({
      success: false,
      message: "Invalid reference: check the user id and other ids",
    });
  }

  return res.status(500).json({ success: false, message: fallbackMessage, error: error.message });
};

const loadStatuses = async (transaction) => {
  const rows = await Status.findAll({
    where: { ps_code: { [Op.in]: ["DRAFT", "RELEASED", "CANCELLED"] } },
    transaction,
  });
  const map = {};
  rows.forEach((r) => {
    map[r.ps_code] = r.ps_id;
  });
  if (!map.DRAFT || !map.RELEASED || !map.CANCELLED) {
    throw new ApiError(500, "Payroll statuses DRAFT, RELEASED and CANCELLED are not configured");
  }
  return map;
};

const empIdAttribute = [
  sequelize.literal(
    `(SELECT o.or_emp_id FROM organizations o
       WHERE o.pr_id = "MonthlyPayroll"."mp_pr_id" AND o.or_emp_id IS NOT NULL
       ORDER BY o.or_id DESC LIMIT 1)`
  ),
  "emp_id",
];

const employeeInclude = {
  model: Personal,
  as: "employee",
  required: false,
  attributes: ["pr_id", "pr_first_name", "pr_last_name", "pr_email"],
};

const statusInclude = {
  model: Status,
  as: "status",
  required: false,
  attributes: ["ps_id", "ps_code"],
};

const toApi = (row) => {
  const r = row.toJSON();
  r.mp_account_number = payrollCrypto.mask(r.mp_account_number);
  return r;
};

const loadOne = async (id) => {
  const header = await Payroll.findByPk(id, {
    attributes: { include: [empIdAttribute] },
    include: [employeeInclude, statusInclude],
  });
  if (!header) return null;

  const details = await Detail.findAll({
    where: { mpd_mp_id: id },
    order: [
      [sequelize.literal(`CASE WHEN "MonthlyPayrollDetail"."mpd_component_type" = 'EARNING' THEN 0 ELSE 1 END`), "ASC"],
      ["mpd_id", "ASC"],
    ],
  });

  return { ...toApi(header), details: details.map((d) => d.toJSON()) };
};

const computeAttendance = async ({ prId, empId, from, to, totalDays }, transaction) => {
  const rows = await sequelize.query(
    `SELECT CAST(ma.attendance_date AS TEXT) AS date,
            LOWER(TRIM(COALESCE(ast.status_name, ''))) AS status,
            CAST(EXTRACT(ISODOW FROM ma.attendance_date) AS INTEGER) AS dow
       FROM public.monthly_attendance ma
       LEFT JOIN public.attendence_status ast ON ast.id = ma.status_id
      WHERE TRIM(ma.emp_id) = :empId
        AND ma.attendance_date BETWEEN :from AND :to`,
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
        AND lr.lr_from_date <= :to
        AND lr.lr_to_date >= :from`,
    { replacements: { prId, from, to }, type: QueryTypes.SELECT, transaction }
  );

  let weeklyOff = 0;
  let holiday = 0;
  let worked = 0;
  let saturdayHalf = 0;
  let otherHalf = 0;
  let paidLeave = 0;
  let unpaidLeave = 0;

  rows.forEach((r) => {
    if (r.status === "weekly off") weeklyOff += 1;
    else if (r.status === "holiday") holiday += 1;
    else if (r.status === "present" || r.status === "working") worked += 1;
    else if (r.status === "half day") {
      if (r.dow === 6) saturdayHalf += 1;
      else otherHalf += 1;
    } else if (r.status === "leave") {
      const cover = leaves.find((l) => l.from_date <= r.date && l.to_date >= r.date);
      if (cover && cover.is_paid) paidLeave += 1;
      else unpaidLeave += 1;
    }
  });

  worked += Math.floor(saturdayHalf / 2) + (otherHalf + (saturdayHalf % 2)) * 0.5;

  const workingDays = Math.max(totalDays - weeklyOff - holiday, 0);
  const absentDays = Math.max(round2(workingDays - worked - paidLeave - unpaidLeave), 0);

  return {
    recordCount: rows.length,
    weeklyOffDays: weeklyOff,
    holidayDays: holiday,
    workingDays,
    workedDays: round2(worked),
    paidLeaveDays: paidLeave,
    unpaidLeaveDays: unpaidLeave,
    absentDays,
    paidDays: round2(worked + paidLeave),
    lopDays: round2(unpaidLeave + absentDays),
  };
};

const overlapWhere = (from, to) => ({
  esc_effective_from: { [Op.lte]: to },
  [Op.or]: [{ esc_effective_to: null }, { esc_effective_to: { [Op.gte]: from } }],
});

const findConfig = (prId, from, to, transaction) =>
  Config.findOne({
    where: { esc_pr_id: prId, ...overlapWhere(from, to) },
    order: [["esc_effective_from", "DESC"]],
    transaction,
  });

const assertNotLocked = async (prId, year, month, transaction) => {
  await sequelize.query("SELECT pg_advisory_xact_lock(:prId, :period)", {
    replacements: { prId, period: year * 100 + month },
    type: QueryTypes.SELECT,
    transaction,
  });
  const [lock] = await sequelize.query(
    `SELECT epl_is_locked
       FROM employee_payroll_lock
      WHERE epl_pr_id = :prId AND epl_year = :year AND epl_month = :month`,
    {
      replacements: { prId, year, month },
      type: QueryTypes.SELECT,
      transaction,
    }
  );
  if (lock && lock.epl_is_locked) {
    throw new ApiError(423, `Payroll is locked for this employee for ${pad2(month)}-${year}`);
  }
};

const loadConfigItems = async (escId, transaction) => {
  const rows = await ConfigItem.findAll({
    where: { escd_esc_id: escId },
    include: [
      {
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
          "pcm_pct_id",
        ],
        required: true,
      },
    ],
    transaction,
  });

  return rows
    .map((r) => ({
      escdId: r.escd_id,
      pcmId: r.escd_pcm_id,
      code: r.payrollComponent.pcm_code,
      name: r.payrollComponent.pcm_name,
      order: r.payrollComponent.pcm_display_order,
      type: r.escd_component_type,
      // effective values (from config item)
      calcType: r.escd_calculation_type,
      base: r.escd_calculation_base,
      value: Number(r.escd_value),
      monthly: Number(r.escd_monthly_amount),
      annual: Number(r.escd_annual_amount),
      // master defaults
      defaultCalcType: r.payrollComponent.pcm_calculation_type,
      defaultBase: r.payrollComponent.pcm_calculation_base,
      defaultValue: Number(r.payrollComponent.pcm_value),
      pctId: r.payrollComponent.pcm_pct_id,
    }))
    .sort((a, b) => a.order - b.order || a.escdId - b.escdId);
};

const makeLine = (item, calculated, remarks) => ({
  mpd_pcm_id: item.pcmId,
  mpd_component_code: item.code,
  mpd_component_name: item.name,
  mpd_component_type: item.type,
  mpd_calculation_type: item.calcType,
  mpd_configured_amount: item.monthly,
  mpd_calculated_amount: calculated,
  mpd_adjustment_amount: 0,
  mpd_final_amount: calculated,
  mpd_remarks: remarks,
  mpd_esa_id: null,
});

const buildRegularLines = (items, monthlyCtc, att) => {
  const factor = att.workingDays > 0 ? Math.min(1, att.paidDays / att.workingDays) : 1;
  const prorateNote = factor < 1 ? `Prorated ${att.paidDays}/${att.workingDays}` : null;

  const earnings = items.filter((i) => i.type === "EARNING");
  const deductions = items.filter((i) => i.type === "DEDUCTION");

  const earned = new Map();
  earnings.forEach((i) =>
    earned.set(i.escdId, round2(i.monthly * (up(i.calcType) === "FIXED" ? 1 : factor)))
  );

  const basicItem = earnings.find((i) => i.code === "BASIC");
  const basicEarned = basicItem ? earned.get(basicItem.escdId) : 0;
  const grossEarned = round2([...earned.values()].reduce((sum, v) => sum + v, 0));
  const ctcEarned = round2(monthlyCtc * factor);

  const lines = [];

  earnings.forEach((i) => lines.push(makeLine(i, earned.get(i.escdId), prorateNote)));

  deductions.forEach((i) => {
    let amount;
    let remarks = null;

    if (up(i.calcType) === "FIXED") {
      amount = i.monthly;
    } else if (att.paidDays <= 0) {
      amount = 0;
      remarks = "No paid days in this period";
    } else {
      const baseAmount = i.base === "BASIC" ? basicEarned : i.base === "GROSS" ? grossEarned : ctcEarned;
      amount = round2((baseAmount * i.value) / 100);
      remarks = `${i.value}% of earned ${i.base}`;
    }

    lines.push(makeLine(i, amount, remarks));
  });

  return lines;
};

const buildAdjustmentLines = async (prId, month, year, transaction) => {
  const rows = await Adjustment.findAll({
    where: {
      esa_pr_id: prId,
      esa_payroll_month: month,
      esa_payroll_year: year,
      esa_status: "PENDING",
      esa_balance_amount: { [Op.gt]: 0 },
    },
    include: [{ model: Type, as: "componentType", attributes: ["pct_name"] }],
    order: [["esa_id", "ASC"]],
    transaction,
  });

  return rows.map((a) => {
    const nature = up(a.componentType.pct_name);
    const adjustmentType = hasVal(a.esa_adjustment_type)
      ? String(a.esa_adjustment_type).trim()
      : null;
    const codeSuffix = (adjustmentType ? up(adjustmentType).replace(/\s+/g, "_") : `OTHER_${nature}`)
      .replace(/[^A-Z0-9_]/g, "")
      .slice(0, 26);
    const amount = round2(a.esa_balance_amount);
    return {
      mpd_pcm_id: null,
      mpd_component_code: `ADJ_${codeSuffix || `OTHER_${nature}`.slice(0, 26)}`,
      mpd_component_name: adjustmentType || titleCase(nature),
      mpd_component_type: nature,
      mpd_calculation_type: null,
      mpd_configured_amount: amount,
      mpd_calculated_amount: amount,
      mpd_adjustment_amount: 0,
      mpd_final_amount: amount,
      mpd_remarks: a.esa_reason,
      mpd_esa_id: a.esa_id,
    };
  });
};

const computeTotals = (lines) => {
  let earnings = 0;
  let deductions = 0;

  lines.forEach((l) => {
    const amount = Number(l.mpd_final_amount);
    if (l.mpd_component_type === "EARNING") earnings += amount;
    else if (l.mpd_component_type === "DEDUCTION") deductions += amount;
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

const encryptAccount = (value) => {
  try {
    return payrollCrypto.encrypt(value);
  } catch (error) {
    throw new ApiError(500, "PAYROLL_ENC_KEY is not configured correctly");
  }
};

const refreshTotals = async (payroll, transaction) => {
  const details = await Detail.findAll({ where: { mpd_mp_id: payroll.mp_id }, transaction });
  const totals = computeTotals(details);
  await payroll.update(
    {
      mp_total_earnings: totals.earnings,
      mp_total_deductions: totals.deductions,
      mp_gross_salary: totals.gross,
      mp_net_salary: totals.net,
    },
    { transaction }
  );
  return totals;
};

const writePayroll = async ({ prId, month, year, userId, remarks, existing, statuses }, transaction) => {
  const { from, to, totalDays } = buildPeriod(year, month);

  if (to >= todayIst()) {
    throw new ApiError(400, "Payroll can be generated only after the month has ended");
  }

  const employee = await Personal.findByPk(prId, { transaction });
  if (!employee) throw new ApiError(404, "Employee not found");

  const config = await findConfig(prId, from, to, transaction);
  if (!config) throw new ApiError(422, MONTHLY_CONFIG_REQUIRED_MESSAGE);

  const items = await loadConfigItems(config.esc_id, transaction);
  if (items.length === 0) throw new ApiError(422, "Salary configuration has no components");

  const att = await computeAttendance(
    { prId, empId: String(config.esc_emp_id).trim(), from, to, totalDays },
    transaction
  );
  if (att.recordCount === 0) throw new ApiError(422, "No attendance records found for this period");

  const regularLines = buildRegularLines(items, Number(config.esc_monthly_ctc), att);
  const adjustmentLines = await buildAdjustmentLines(prId, month, year, transaction);
  const lines = [...regularLines, ...adjustmentLines];
  const totals = computeTotals(lines);

  const bank = await BankAccount.findOne({
    where: { pr_id: prId, ba_is_active: true },
    order: [["ba_id", "DESC"]],
    transaction,
  });

  const warnings = [];
  if (!bank) warnings.push("No active bank account found for this employee");
  if (totals.gross > 0 && totals.net === 0) warnings.push("Deductions are equal to or exceed earnings; net salary is 0");
  if (att.lopDays > 0) warnings.push(`${att.lopDays} loss of pay day(s) applied`);

  const values = {
    mp_esc_id: config.esc_id,
    mp_from_date: from,
    mp_to_date: to,
    mp_payroll_run_date: null,
    mp_total_days: totalDays,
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
    mp_account_number: bank ? encryptAccount(bank.ba_account_number) : null,
    mp_ifsc_code: bank ? bank.ba_ifsc_code : null,
    mp_branch_name: bank ? bank.ba_branch_name : null,
  };

  let payroll;

  if (existing) {
    await Detail.destroy({ where: { mpd_mp_id: existing.mp_id }, transaction });
    await existing.update(
      {
        ...values,
        mp_remarks: hasVal(remarks) ? remarks : existing.mp_remarks,
        mp_updated_by: userId,
        mp_updated_at: new Date(),
      },
      { transaction }
    );
    payroll = existing;
  } else {
    payroll = await Payroll.create(
      {
        ...values,
        mp_pr_id: prId,
        mp_year: year,
        mp_month: month,
        mp_ps_status: statuses.DRAFT,
        mp_payment_status: "PENDING",
        mp_remarks: hasVal(remarks) ? remarks : null,
        mp_created_by: userId,
      },
      { transaction }
    );
  }

  await Detail.bulkCreate(
    lines.map((l) => ({ ...l, mpd_mp_id: payroll.mp_id })),
    { transaction }
  );

  return { payroll, warnings };
};

const saveReleasedPayrollSlip = async (payroll, details, releasedBy, releasedAt, transaction, writtenFiles) => {
  await sequelize.query("SELECT pg_advisory_xact_lock(:prId, :period)", {
    replacements: { prId: payroll.mp_pr_id, period: payroll.mp_year * 100 + payroll.mp_month },
    type: QueryTypes.SELECT,
    transaction,
  });

  let salarySlip = await SalarySlips.findOne({
    where: { employee_id: payroll.mp_pr_id, month: payroll.mp_month, year: payroll.mp_year },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (salarySlip) {
    const existingFile = await SalarySlipFiles.findOne({
      where: { salary_slip_id: salarySlip.salary_slip_id },
      transaction,
      order: [["created_at", "DESC"]],
    });
    if (existingFile) {
      const existingPath = path.join(
        __dirname,
        "..",
        String(existingFile.file_path).replace(/^\/+/, "")
      );
      if (fs.existsSync(existingPath)) {
        await salarySlip.update(
          {
            payroll_date: payroll.mp_payroll_run_date,
            payroll_release_date: releasedAt,
            is_published: true,
            published_at: releasedAt,
            published_by: releasedBy,
          },
          { transaction }
        );
        return salarySlip.salary_slip_id;
      }
      await existingFile.destroy({ transaction });
    }
  }

  const employee = await Personal.findByPk(payroll.mp_pr_id, { transaction });
  if (!employee) throw new ApiError(404, "Employee not found while creating salary slip");

  const taxDetails = await db.EmpTaxDetails.findByPk(payroll.mp_pr_id, { transaction });
  const organization = await Organizations.findOne({
    where: { pr_id: payroll.mp_pr_id },
    order: [["or_id", "DESC"]],
    transaction,
  });
  let departmentName = null;
  if (organization?.or_department_id && db.DepartmentMaster) {
    const department = await db.DepartmentMaster.findByPk(organization.or_department_id, {
      attributes: ["DepartmentName"],
      transaction,
    });
    departmentName = department?.DepartmentName || null;
  }

  if (!salarySlip) {
    const now = new Date();
    salarySlip = await SalarySlips.create(
      {
        employee_id: payroll.mp_pr_id,
        month: payroll.mp_month,
        year: payroll.mp_year,
        salary_slip_no: null,
        payroll_date: payroll.mp_payroll_run_date,
        payroll_release_date: releasedAt,
        salary_generated_date: todayIst(),
        is_published: false,
        created_by: releasedBy,
        created_at: now,
        published_at: releasedAt,
        published_by: releasedBy,
      },
      { transaction }
    );
    await salarySlip.update(
      { salary_slip_no: `PAY-${payroll.mp_year}${pad2(payroll.mp_month)}-${salarySlip.salary_slip_id}` },
      { transaction }
    );
  }

  const pdf = await buildPayrollSlipPdf({ payroll, employee, organization, departmentName, taxDetails, details });
  const folderName = String(organization?.or_emp_id || payroll.mp_pr_id).replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `SalarySlip_${salarySlip.salary_slip_id}.pdf`;
  const employeeDirectory = path.join(__dirname, "..", "IHRDocument", folderName);
  const absolutePath = path.join(employeeDirectory, filename);
  await fs.promises.mkdir(employeeDirectory, { recursive: true });
  await fs.promises.writeFile(absolutePath, pdf, { flag: "wx" });
  writtenFiles.push(absolutePath);

  await SalarySlipFiles.create(
    {
      salary_slip_id: salarySlip.salary_slip_id,
      file_path: `/IHRDocument/${folderName}/${filename}`,
      file_size: pdf.length,
      created_by: releasedBy,
      created_at: new Date(),
    },
    { transaction }
  );

  await salarySlip.update(
    { is_published: true, published_at: releasedAt, published_by: releasedBy },
    { transaction }
  );
  return salarySlip.salary_slip_id;
};

const releaseOne = async (id, releasedBy, payrollRunDate) => {
  const writtenFiles = [];
  try {
    return await sequelize.transaction(async (t) => {
      const statuses = await loadStatuses(t);
      const payroll = await Payroll.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!payroll) throw new ApiError(404, "Payroll not found");
      if (payroll.mp_ps_status !== statuses.DRAFT) {
        throw new ApiError(409, "Only DRAFT payroll can be released");
      }

      const details = await Detail.findAll({ where: { mpd_mp_id: id }, transaction: t });
      if (details.length === 0) throw new ApiError(409, "Payroll has no lines");

      for (const line of details.filter((d) => d.mpd_esa_id !== null)) {
        const adj = await Adjustment.findByPk(line.mpd_esa_id, { transaction: t, lock: t.LOCK.UPDATE });
        const finalAmount = Number(line.mpd_final_amount);

        if (!adj || adj.esa_status !== "PENDING" || Number(adj.esa_balance_amount) + 0.005 < finalAmount) {
          throw new ApiError(
            409,
            `Adjustment ${line.mpd_esa_id} has changed since this payroll was generated. Regenerate the payroll`
          );
        }

        const applied = round2(Number(adj.esa_applied_amount) + finalAmount);
        const balance = round2(Number(adj.esa_amount) - applied);

        await adj.update(
          {
            esa_applied_amount: applied,
            esa_balance_amount: balance,
            esa_status: balance <= 0 ? "APPLIED" : "PENDING",
            esa_mp_id: id,
            esa_updated_by: releasedBy,
            esa_updated_at: new Date(),
          },
          { transaction: t }
        );
      }

      await refreshTotals(payroll, t);
      const releasedAt = new Date();

      await payroll.update(
        {
          mp_ps_status: statuses.RELEASED,
          mp_released_by: releasedBy,
          mp_payroll_run_date: payrollRunDate,
          mp_updated_by: releasedBy,
          mp_updated_at: releasedAt,
        },
        { transaction: t }
      );

      const salarySlipId = await saveReleasedPayrollSlip(payroll, details, releasedBy, releasedAt, t, writtenFiles);
      return { payrollId: payroll.mp_id, salarySlipId };
    });
  } catch (error) {
    for (const filePath of writtenFiles) {
      try {
        await fs.promises.unlink(filePath);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") console.error("Failed to remove rolled-back payroll slip", cleanupError);
      }
    }
    throw error;
  }
};

const cancelOne = (id, reason, userId) =>
  sequelize.transaction(async (t) => {
    const statuses = await loadStatuses(t);
    const payroll = await Payroll.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!payroll) throw new ApiError(404, "Payroll not found");
    if (payroll.mp_ps_status === statuses.CANCELLED) throw new ApiError(409, "Payroll is already cancelled");
    if (payroll.mp_payment_status === "PAID") {
      throw new ApiError(409, "A paid payroll cannot be cancelled");
    }

    if (payroll.mp_ps_status === statuses.RELEASED) {
      const details = await Detail.findAll({ where: { mpd_mp_id: id }, transaction: t });

      for (const line of details.filter((d) => d.mpd_esa_id !== null)) {
        const adj = await Adjustment.findByPk(line.mpd_esa_id, { transaction: t, lock: t.LOCK.UPDATE });
        if (!adj) continue;

        const applied = Math.max(0, round2(Number(adj.esa_applied_amount) - Number(line.mpd_final_amount)));
        const balance = round2(Number(adj.esa_amount) - applied);

        await adj.update(
          {
            esa_applied_amount: applied,
            esa_balance_amount: balance,
            esa_status: adj.esa_status === "CANCELLED" ? "CANCELLED" : "PENDING",
            esa_mp_id: adj.esa_mp_id === id ? null : adj.esa_mp_id,
            esa_updated_by: userId,
            esa_updated_at: new Date(),
          },
          { transaction: t }
        );
      }
    }

    await payroll.update(
      {
        mp_ps_status: statuses.CANCELLED,
        mp_cancel_reason: reason,
        mp_updated_by: userId,
        mp_updated_at: new Date(),
      },
      { transaction: t }
    );

    return payroll.mp_id;
  });

exports.generate = async (req, res) => {
  try {
    const month = parseMonth(req.body.mp_month);
    const year = parseYear(req.body.mp_year);
    const createdBy = parseUserId(req.body.created_by, "created_by", true);
    const remarks = hasVal(req.body.mp_remarks) ? String(req.body.mp_remarks).trim() : null;

    const { from, to } = buildPeriod(year, month);
    if (to >= todayIst()) {
      throw new ApiError(400, "Payroll can be generated only after the month has ended");
    }

    let prIds;

    if (req.body.pr_ids !== undefined) {
      if (!Array.isArray(req.body.pr_ids) || req.body.pr_ids.length === 0) {
        throw new ApiError(400, "pr_ids must be a non-empty array");
      }
      prIds = [...new Set(req.body.pr_ids.map((v) => parseId(v, "pr_ids item")))];
    } else {
      const configs = await Config.findAll({
        attributes: ["esc_pr_id"],
        where: overlapWhere(from, to),
        group: ["esc_pr_id"],
        raw: true,
      });
      prIds = configs.map((c) => c.esc_pr_id);
    }

    if (prIds.length === 0) {
      throw new ApiError(422, MONTHLY_CONFIG_REQUIRED_MESSAGE);
    }

    const statuses = await loadStatuses();
    const existingPayrolls = await Payroll.findAll({
      attributes: ["mp_id", "mp_pr_id", "mp_esc_id", "mp_ps_status"],
      where: {
        mp_pr_id: { [Op.in]: prIds },
        mp_year: year,
        mp_month: month,
      },
      raw: true,
    });
    const placeholderIds = existingPayrolls
      .filter((payroll) => payroll.mp_ps_status === statuses.DRAFT && !payroll.mp_esc_id)
      .map((payroll) => payroll.mp_id);
    const placeholderDetails = placeholderIds.length
      ? await Detail.findAll({
          attributes: ["mpd_mp_id"],
          where: { mpd_mp_id: { [Op.in]: placeholderIds } },
          raw: true,
        })
      : [];
    const detailPayrollIds = new Set(placeholderDetails.map((detail) => detail.mpd_mp_id));
    const payrollCountsByPrId = existingPayrolls.reduce((counts, payroll) => {
      const prId = Number(payroll.mp_pr_id);
      counts.set(prId, (counts.get(prId) || 0) + 1);
      return counts;
    }, new Map());
    const alreadyGeneratedPrIds = new Set(
      existingPayrolls
        .filter(
          (payroll) =>
            payrollCountsByPrId.get(Number(payroll.mp_pr_id)) > 1 ||
            payroll.mp_ps_status !== statuses.DRAFT ||
            payroll.mp_esc_id ||
            detailPayrollIds.has(payroll.mp_id)
        )
        .map((payroll) => Number(payroll.mp_pr_id))
    );
    const prIdsToGenerate = prIds.filter((prId) => !alreadyGeneratedPrIds.has(prId));

    const configurations = prIdsToGenerate.length
      ? await Config.findAll({
          attributes: ["esc_pr_id"],
          where: {
            esc_pr_id: { [Op.in]: prIdsToGenerate },
            ...overlapWhere(from, to),
          },
          group: ["esc_pr_id"],
          raw: true,
        })
      : [];
    const configuredPrIds = new Set(configurations.map((config) => Number(config.esc_pr_id)));
    if (prIdsToGenerate.some((prId) => !configuredPrIds.has(prId))) {
      throw new ApiError(422, MONTHLY_CONFIG_REQUIRED_MESSAGE);
    }

    const created = [];
    const skipped = [];
    const failed = [];

    for (const prId of prIds) {
      try {
        const result = await sequelize.transaction(async (t) => {
          await assertNotLocked(prId, year, month, t);
          const existingRecords = await Payroll.findAll({
            where: {
              mp_pr_id: prId,
              mp_year: year,
              mp_month: month,
            },
            transaction: t,
            lock: t.LOCK.UPDATE,
            order: [["mp_id", "ASC"]],
          });
          if (existingRecords.length > 1) {
            throw new ApiError(409, "Multiple payroll records already exist for this employee and month");
          }
          const existing = existingRecords[0] || null;
          let placeholder = null;
          if (existing) {
            const details = await Detail.findOne({
              where: { mpd_mp_id: existing.mp_id },
              attributes: ["mpd_id"],
              transaction: t,
            });
            if (existing.mp_ps_status !== statuses.DRAFT || existing.mp_esc_id || details) {
              throw new ApiError(409, `Payroll already exists (id ${existing.mp_id})`);
            }
            placeholder = existing;
          }

          return writePayroll(
            { prId, month, year, userId: createdBy, remarks, existing: placeholder, statuses },
            t
          );
        });

        created.push({
          mp_id: result.payroll.mp_id,
          pr_id: prId,
          net_salary: Number(result.payroll.mp_net_salary),
          warnings: result.warnings,
        });
      } catch (error) {
        if (error instanceof ApiError) {
          skipped.push({ pr_id: prId, reason: error.message });
        } else {
          console.error("Payroll generation failed for employee", prId, error);
          failed.push({ pr_id: prId, error: error.message });
        }
      }
    }

    const allSkippedForMissingConfig =
      created.length === 0 &&
      failed.length === 0 &&
      skipped.length === prIds.length &&
      skipped.every((item) => item.reason === MONTHLY_CONFIG_REQUIRED_MESSAGE);

    return res.status(created.length > 0 ? 201 : 422).json({
      success: created.length > 0,
      message: allSkippedForMissingConfig
        ? MONTHLY_CONFIG_REQUIRED_MESSAGE
        : `${created.length} payroll(s) created, ${skipped.length} skipped, ${failed.length} failed`,
      data: { created, skipped, failed },
    });
  } catch (error) {
    return sendError(res, error, "Failed to generate payroll");
  }
};

exports.regenerate = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by", true);

    let warnings = [];

    await sequelize.transaction(async (t) => {
      const statuses = await loadStatuses(t);
      const existing = await Payroll.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!existing) throw new ApiError(404, "Payroll not found");
      if (existing.mp_ps_status !== statuses.DRAFT) {
        throw new ApiError(409, "Only DRAFT payroll can be regenerated");
      }

      const result = await writePayroll(
        {
          prId: existing.mp_pr_id,
          month: existing.mp_month,
          year: existing.mp_year,
          userId: updatedBy,
          remarks: req.body.mp_remarks,
          existing,
          statuses,
        },
        t
      );
      warnings = result.warnings;
    });

    return res.status(200).json({
      success: true,
      message: "Payroll regenerated successfully",
      warnings,
      data: await loadOne(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to regenerate payroll");
  }
};

exports.getAll = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const offset = (page - 1) * limit;

    const sortOrder = String(req.query.sortOrder).toUpperCase() === "ASC" ? "ASC" : "DESC";
    const sortMap = {
      mp_id: [["mp_id", sortOrder]],
      mp_net_salary: [["mp_net_salary", sortOrder]],
      mp_created_at: [["mp_created_at", sortOrder]],
      period: [
        ["mp_year", sortOrder],
        ["mp_month", sortOrder],
      ],
    };
    const order = [...(sortMap[req.query.sortBy] || sortMap.period), ["mp_id", "DESC"]];

    const where = {};

    where.mp_esc_id = { [Op.ne]: null };
    if (hasVal(req.query.pr_id)) where.mp_pr_id = parseId(req.query.pr_id, "pr_id");
    if (hasVal(req.query.month)) where.mp_month = parseMonth(req.query.month);
    if (hasVal(req.query.year)) where.mp_year = parseYear(req.query.year);

    if (hasVal(req.query.status)) {
      const statuses = await loadStatuses();
      const code = up(req.query.status);
      if (!statuses[code]) throw new ApiError(400, "status must be DRAFT, RELEASED or CANCELLED");
      where.mp_ps_status = statuses[code];
    }

    if (hasVal(req.query.payment_status)) {
      const paymentStatus = up(req.query.payment_status);
      if (!PAYMENT_STATUSES.includes(paymentStatus)) {
        throw new ApiError(400, `payment_status must be one of: ${PAYMENT_STATUSES.join(", ")}`);
      }
      where.mp_payment_status = paymentStatus;
    }

    if (req.query.search && req.query.search.trim()) {
      const like = sequelize.escape(`%${req.query.search.trim()}%`);
      where[Op.or] = [
        {
          mp_pr_id: {
            [Op.in]: sequelize.literal(
              `(SELECT p.pr_id FROM personal p WHERE p.pr_first_name ILIKE ${like} OR p.pr_last_name ILIKE ${like})`
            ),
          },
        },
        {
          mp_pr_id: {
            [Op.in]: sequelize.literal(`(SELECT o.pr_id FROM organizations o WHERE o.or_emp_id ILIKE ${like})`),
          },
        },
      ];
    }
    
    console.log("-------------------------------------------------------------------");

    const { count, rows } = await Payroll.findAndCountAll({
      where,
      attributes: { include: [empIdAttribute] },
      include: [employeeInclude, statusInclude],
      limit,
      offset,
      order,
    });

    const t = await Payroll.findOne({
      where,
      attributes: [
        [fn("COUNT", col("mp_id")), "total_records"],
        [fn("COALESCE", fn("SUM", col("mp_total_earnings")), 0), "total_earnings"],
        [fn("COALESCE", fn("SUM", col("mp_total_deductions")), 0), "total_deductions"],
        [fn("COALESCE", fn("SUM", col("mp_net_salary")), 0), "total_net_salary"],
      ],
      raw: true,
    });

    return res.status(200).json({
      success: true,
      message: "Payroll records fetched successfully",
      data: rows.map(toApi),
      totals: {
        total_records: Number(t.total_records) || 0,
        total_earnings: round2(t.total_earnings),
        total_deductions: round2(t.total_deductions),
        total_net_salary: round2(t.total_net_salary),
      },
      pagination: {
        currentPage: page,
        totalItems: count,
        totalPages: Math.max(Math.ceil(count / limit), 1),
        limit,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll records");
  }
};

exports.getPayrollPeriods = async (req, res) => {
  try {
    const replacements = {};
    const filters = [];

    if (hasVal(req.query.month)) {
      replacements.month = parseMonth(req.query.month);
      filters.push("p.mp_month = :month");
    }
    if (hasVal(req.query.year)) {
      replacements.year = parseYear(req.query.year);
      filters.push("p.mp_year = :year");
    }

    const rows = await sequelize.query(
      `WITH latest_payroll AS (
         SELECT DISTINCT ON (mp_year, mp_month, mp_pr_id)
                mp_id, mp_year, mp_month, mp_pr_id, mp_from_date, mp_to_date,
                mp_payroll_run_date, mp_ps_status
           FROM monthly_payroll
          WHERE mp_esc_id IS NOT NULL
          ORDER BY mp_year, mp_month, mp_pr_id, mp_id DESC
       )
          
       SELECT p.mp_year,
              p.mp_month,
              MIN(p.mp_from_date)::text AS period_start,
              MAX(p.mp_to_date)::text AS period_end,
              MAX(p.mp_payroll_run_date)::text AS mp_payroll_run_date,
              COUNT(DISTINCT p.mp_pr_id)::integer AS number_of_employees,
              CASE
                WHEN COUNT(DISTINCT s.ps_code) = 1 THEN MIN(s.ps_code)
                ELSE 'MIXED'
              END AS status
         FROM latest_payroll p
         LEFT JOIN payroll_status s ON s.ps_id = p.mp_ps_status
        ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
        GROUP BY p.mp_year, p.mp_month
        ORDER BY p.mp_year DESC, p.mp_month DESC`,
      { replacements, type: QueryTypes.SELECT }
    );

    return res.status(200).json({
      success: true,
      message: "Payroll periods fetched successfully",
      data: rows.map((row) => {
        const year = Number(row.mp_year);
        const month = Number(row.mp_month);
        const monthName = new Intl.DateTimeFormat("en-US", {
          month: "long",
          timeZone: "UTC",
        }).format(new Date(Date.UTC(year, month - 1, 1)));

        return {
          title: `${monthName}, ${year}`,
          month,
          year,
          pay_period: { from: row.period_start, to: row.period_end },
          mp_payroll_run_date: row.mp_payroll_run_date
            ? String(row.mp_payroll_run_date).slice(0, 10)
            : null,
          number_of_employees: Number(row.number_of_employees),
          status: row.status,
        };
      }),
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll periods");
  }
};

exports.getById = async (req, res) => {
  try {
    const data = await loadOne(parseId(req.params.id, "id"));

    if (!data) {
      return res.status(404).json({ success: false, message: "Payroll not found" });
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll");
  }
};

exports.updateRemarks = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by", true);

    if (req.body.mp_remarks === undefined) {
      return res.status(400).json({ success: false, message: "mp_remarks is required" });
    }

    const payroll = await Payroll.findByPk(id);
    if (!payroll) return res.status(404).json({ success: false, message: "Payroll not found" });

    await payroll.update({
      mp_remarks: hasVal(req.body.mp_remarks) ? String(req.body.mp_remarks).trim() : null,
      mp_updated_by: updatedBy,
      mp_updated_at: new Date(),
    });

    return res.status(200).json({
      success: true,
      message: "Payroll remarks updated successfully",
      data: await loadOne(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payroll remarks");
  }
};

exports.updateDetail = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const mpdId = parseId(req.params.mpdId, "detail id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by", true);
    const { mpd_adjustment_amount, mpd_remarks } = req.body;

    if (mpd_adjustment_amount === undefined && mpd_remarks === undefined) {
      return res.status(400).json({
        success: false,
        message: "Send mpd_adjustment_amount and/or mpd_remarks",
      });
    }

    if (mpd_adjustment_amount !== undefined) {
      if (!hasVal(mpd_adjustment_amount) || isNaN(Number(mpd_adjustment_amount))) {
        throw new ApiError(400, "mpd_adjustment_amount must be a number");
      }
      if (Math.abs(Number(mpd_adjustment_amount)) > MAX_AMOUNT) {
        throw new ApiError(400, "mpd_adjustment_amount is too large");
      }
    }

    await sequelize.transaction(async (t) => {
      const statuses = await loadStatuses(t);
      const payroll = await Payroll.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!payroll) throw new ApiError(404, "Payroll not found");
      if (payroll.mp_ps_status !== statuses.DRAFT) {
        throw new ApiError(409, "Only DRAFT payroll can be corrected");
      }

      const line = await Detail.findOne({ where: { mpd_id: mpdId, mpd_mp_id: id }, transaction: t });
      if (!line) throw new ApiError(404, "Payroll line not found");

      if (line.mpd_esa_id !== null) {
        throw new ApiError(
          409,
          "This line comes from a salary adjustment. Edit or cancel the adjustment and regenerate the payroll"
        );
      }

      const changes = {};

      if (mpd_adjustment_amount !== undefined) {
        const adjustment = round2(mpd_adjustment_amount);
        const finalAmount = round2(Number(line.mpd_calculated_amount) + adjustment);
        if (finalAmount < 0) throw new ApiError(400, "Final amount cannot be negative");
        changes.mpd_adjustment_amount = adjustment;
        changes.mpd_final_amount = finalAmount;
      }

      if (mpd_remarks !== undefined) {
        changes.mpd_remarks = hasVal(mpd_remarks) ? String(mpd_remarks).trim() : null;
      }

      await line.update(changes, { transaction: t });
      await refreshTotals(payroll, t);
      await payroll.update({ mp_updated_by: updatedBy, mp_updated_at: new Date() }, { transaction: t });
    });

    return res.status(200).json({
      success: true,
      message: "Payroll line updated successfully",
      data: await loadOne(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payroll line");
  }
};

exports.release = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const releasedBy = parseUserId(req.body.released_by, "released_by", true);
    const payrollRunDate = parsePayrollRunDate(req.body.mp_payroll_run_date);

    const releaseResult = await releaseOne(id, releasedBy, payrollRunDate);

    return res.status(200).json({
      success: true,
      message: "Payroll released successfully",
      data: await loadOne(id),
      salary_slip: {
        salary_slip_id: releaseResult.salarySlipId,
        file_url: `/api/salary-slips/${releaseResult.salarySlipId}/file`,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to release payroll");
  }
};

exports.releaseBulk = async (req, res) => {
  try {
    const releasedBy = parseUserId(req.body.released_by, "released_by", true);
    const payrollRunDate = parsePayrollRunDate(req.body.mp_payroll_run_date);
    const statuses = await loadStatuses();

    let ids;

    if (req.body.ids !== undefined) {
      if (!Array.isArray(req.body.ids) || req.body.ids.length === 0) {
        throw new ApiError(400, "ids must be a non-empty array");
      }
      ids = [...new Set(req.body.ids.map((v) => parseId(v, "ids item")))];
    } else {
      const month = parseMonth(req.body.mp_month);
      const year = parseYear(req.body.mp_year);
      const drafts = await Payroll.findAll({
        attributes: ["mp_id"],
        where: { mp_year: year, mp_month: month, mp_ps_status: statuses.DRAFT },
        order: [["mp_id", "ASC"]],
        raw: true,
      });
      ids = drafts.map((d) => d.mp_id);
    }

    if (ids.length === 0) throw new ApiError(404, "No DRAFT payroll found to release");

    const released = [];
    const salarySlips = [];
    const failed = [];

    for (const id of ids) {
      try {
        const releaseResult = await releaseOne(id, releasedBy, payrollRunDate);
        released.push(id);
        salarySlips.push({
          payroll_id: releaseResult.payrollId,
          salary_slip_id: releaseResult.salarySlipId,
          file_url: `/api/salary-slips/${releaseResult.salarySlipId}/file`,
        });
      } catch (error) {
        failed.push({ mp_id: id, reason: error.message });
      }
    }

    return res.status(released.length > 0 ? 200 : 422).json({
      success: released.length > 0,
      message: `${released.length} payroll(s) released, ${failed.length} failed`,
      data: { released, salary_slips: salarySlips, failed },
    });
  } catch (error) {
    return sendError(res, error, "Failed to release payroll");
  }
};

exports.cancel = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by", true);

    if (!hasVal(req.body.mp_cancel_reason) || !String(req.body.mp_cancel_reason).trim()) {
      return res.status(400).json({ success: false, message: "mp_cancel_reason is required" });
    }
    const reason = String(req.body.mp_cancel_reason).trim();
    if (reason.length > 255) {
      return res.status(400).json({ success: false, message: "mp_cancel_reason must be at most 255 characters" });
    }

    await cancelOne(id, reason, updatedBy);

    return res.status(200).json({
      success: true,
      message: "Payroll cancelled successfully",
      data: await loadOne(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to cancel payroll");
  }
};

exports.updatePayment = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by", true);

    if (!hasVal(req.body.payment_status)) {
      return res.status(400).json({ success: false, message: "payment_status is required" });
    }

    const paymentStatus = up(req.body.payment_status);
    if (!PAYMENT_STATUSES.includes(paymentStatus)) {
      return res.status(400).json({
        success: false,
        message: `payment_status must be one of: ${PAYMENT_STATUSES.join(", ")}`,
      });
    }

    const changes = {
      mp_payment_status: paymentStatus,
      mp_payment_date: null,
      mp_payment_reference: null,
      mp_payment_failure_reason: null,
    };

    if (paymentStatus === "PAID") {
      const paymentDate = hasVal(req.body.payment_date) ? req.body.payment_date : todayIst();
      if (!isValidYmd(paymentDate)) {
        return res.status(400).json({ success: false, message: "payment_date must be YYYY-MM-DD" });
      }
      changes.mp_payment_date = paymentDate;
      if (hasVal(req.body.payment_reference)) {
        const reference = String(req.body.payment_reference).trim();
        if (reference.length > 100) {
          return res.status(400).json({ success: false, message: "payment_reference must be at most 100 characters" });
        }
        changes.mp_payment_reference = reference;
      }
    }

    if (paymentStatus === "FAILED") {
      if (!hasVal(req.body.payment_failure_reason) || !String(req.body.payment_failure_reason).trim()) {
        return res.status(400).json({ success: false, message: "payment_failure_reason is required" });
      }
      const failure = String(req.body.payment_failure_reason).trim();
      if (failure.length > 255) {
        return res.status(400).json({ success: false, message: "payment_failure_reason must be at most 255 characters" });
      }
      changes.mp_payment_failure_reason = failure;
    }

    await sequelize.transaction(async (t) => {
      const statuses = await loadStatuses(t);
      const payroll = await Payroll.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!payroll) throw new ApiError(404, "Payroll not found");
      if (payroll.mp_ps_status !== statuses.RELEASED) {
        throw new ApiError(409, "Payment can be updated only for RELEASED payroll");
      }

      await payroll.update(
        { ...changes, mp_updated_by: updatedBy, mp_updated_at: new Date() },
        { transaction: t }
      );
    });

    return res.status(200).json({
      success: true,
      message: "Payment status updated successfully",
      data: await loadOne(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payment status");
  }
};



exports.employeeStatus = async (req, res) => {
  try {
    const month = parseMonth(req.query.month);
    const year = parseYear(req.query.year);

    const departmentId = hasVal(req.query.department_id)
      ? parseId(req.query.department_id, "department_id")
      : null;

    const configFilter = hasVal(req.query.config_status)
      ? up(req.query.config_status)
      : null;

    if (
      configFilter &&
      !["CONFIGURED", "NOT_CONFIGURED"].includes(configFilter)
    ) {
      throw new ApiError(
        400,
        "config_status must be CONFIGURED or NOT_CONFIGURED"
      );
    }

    const monthlyConfigFilter = hasVal(
      req.query.monthly_config_status
    )
      ? up(req.query.monthly_config_status)
      : null;

    if (
      monthlyConfigFilter &&
      !["CONFIGURED", "NOT_CONFIGURED"].includes(
        monthlyConfigFilter
      )
    ) {
      throw new ApiError(
        400,
        "monthly_config_status must be CONFIGURED or NOT_CONFIGURED"
      );
    }

    const payrollFilter = hasVal(req.query.payroll_status)
      ? up(req.query.payroll_status)
      : null;

    if (
      payrollFilter &&
      !["NOT_GENERATED", "DRAFT", "RELEASED"].includes(payrollFilter)
    ) {
      throw new ApiError(
        400,
        "payroll_status must be NOT_GENERATED, DRAFT or RELEASED"
      );
    }

    const search = hasVal(req.query.search)
      ? String(req.query.search)
          .trim()
          .toLowerCase()
          .replace(/\s+/g, " ")
      : "";

    const { from, to } = buildPeriod(year, month);
    const monthEnded = to < todayIst();

    const deptSql = departmentId
      ? "AND o.or_department_id = :departmentId"
      : "";

    const rows = await sequelize.query(
      `
      WITH emp AS (
        SELECT DISTINCT ON (o.pr_id)
               o.pr_id,
               o.or_emp_id,
               o.or_department_id,
               o.or_joining_date,
               o.or_leaving_date
          FROM organizations o
          JOIN personal p ON p.pr_id = o.pr_id
         WHERE o.or_is_active = TRUE
           AND COALESCE(p.pr_is_active, TRUE) = TRUE
           AND (o.or_joining_date IS NULL OR o.or_joining_date <= :to)
           AND (o.or_leaving_date IS NULL OR o.or_leaving_date >= :from)
           ${deptSql}
         ORDER BY o.pr_id, o.or_id DESC
      )

      SELECT
             e.pr_id,
             e.or_emp_id AS emp_id,
             e.or_department_id AS department_id,
             d."DepartmentName" AS department_name,

             p.pr_first_name,
             p.pr_last_name,

             CAST(e.or_joining_date AS TEXT) AS joining_date,
             CAST(e.or_leaving_date AS TEXT) AS leaving_date,

             -- Annual salary configuration
             cfg.esc_id,
             cfg.esc_annual_ctc,
             cfg.esc_monthly_ctc,
             CAST(cfg.esc_effective_from AS TEXT) AS esc_effective_from,
             CAST(cfg.esc_effective_to AS TEXT) AS esc_effective_to,
             cfg.esc_is_current,
             cfg.component_count,
             cfg.earnings_monthly,
             cfg.deductions_monthly,

             -- Monthly payroll / monthly configuration
             mp.mp_id,
             mp.mp_esc_id,
             mp.ps_code,
             mp.mp_gross_salary,
             mp.mp_total_deductions,
             mp.mp_net_salary,
             mp.mp_paid_days,
             mp.mp_lop_days,
             mp.mp_payment_status,
             CAST(mp.mp_payment_date AS TEXT) AS mp_payment_date,
             CAST(mp.mp_payroll_run_date AS DATE)::text AS mp_payroll_run_date,
             TO_CHAR(mp.mp_created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' AS mp_configuration_time,

             draft.pd_id,
             TO_CHAR(draft.pd_updated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS') || '+05:30' AS draft_last_change,
             TO_CHAR(draft.pd_created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS draft_save_date,

             -- Monthly payroll lock status
             COALESCE(epl.epl_is_locked, FALSE) AS epl_is_locked

        FROM emp e

        JOIN personal p
          ON p.pr_id = e.pr_id

        LEFT JOIN department_master d
          ON d."DepartmentId" = e.or_department_id

        -- Annual salary configuration
        LEFT JOIN LATERAL (
          SELECT
                 c.esc_id,
                 c.esc_annual_ctc,
                 c.esc_monthly_ctc,
                 c.esc_effective_from,
                 c.esc_effective_to,
                 c.esc_is_current,

                 (
                   SELECT COUNT(*)
                     FROM employee_salary_component_itd x
                    WHERE x.escd_esc_id = c.esc_id
                 )::int AS component_count,

                 (
                   SELECT COALESCE(SUM(x.escd_monthly_amount), 0)
                     FROM employee_salary_component_itd x
                    WHERE x.escd_esc_id = c.esc_id
                      AND x.escd_component_type = 'EARNING'
                 ) AS earnings_monthly,

                 (
                   SELECT COALESCE(SUM(x.escd_monthly_amount), 0)
                     FROM employee_salary_component_itd x
                    WHERE x.escd_esc_id = c.esc_id
                      AND x.escd_component_type = 'DEDUCTION'
                 ) AS deductions_monthly

            FROM employee_salary_configuration c

           WHERE c.esc_pr_id = e.pr_id
             AND c.esc_effective_from <= :to
             AND (
               c.esc_effective_to IS NULL
               OR c.esc_effective_to >= :from
             )

           ORDER BY c.esc_effective_from DESC
           LIMIT 1

        ) cfg ON TRUE

        -- Monthly configuration / payroll record
        LEFT JOIN LATERAL (
          SELECT
                 m.*,
                 s.ps_code

            FROM monthly_payroll m

            JOIN payroll_status s
              ON s.ps_id = m.mp_ps_status

           WHERE m.mp_pr_id = e.pr_id
             AND m.mp_year = :year
             AND m.mp_month = :month
             AND s.ps_code <> 'CANCELLED'

           ORDER BY m.mp_id DESC
           LIMIT 1

        ) mp ON TRUE

        -- Saved payroll draft
        LEFT JOIN LATERAL (
          SELECT
                 d.pd_id,
                 d.pd_created_at,
                 d.pd_updated_at

            FROM employee_payroll_draft d

           WHERE d.pd_pr_id = e.pr_id
             AND d.pd_year = :year
             AND d.pd_month = :month

           LIMIT 1

        ) draft ON TRUE

        -- Monthly payroll lock
        LEFT JOIN employee_payroll_lock epl
          ON epl.epl_pr_id = e.pr_id
         AND epl.epl_year = :year
         AND epl.epl_month = :month

       ORDER BY
         p.pr_first_name,
         p.pr_last_name
      `,
      {
        replacements: {
          from,
          to,
          year,
          month,
          departmentId,
        },
        type: QueryTypes.SELECT,
      }
    );

    // --------------------------------------------------
    // Employee response mapping
    // --------------------------------------------------
    let data = rows.map((r) => {
      // Annual salary configuration
      const configured = r.esc_id !== null;

      // Monthly configuration:
      // A monthly_payroll record exists for this month.
      // This is independent of payroll generation.
      const monthlyConfigured = r.mp_id !== null;

      // Payroll generation:
      // mp_esc_id is assigned when payroll is generated.
      const hasGeneratedPayroll =
        !!r.mp_id && !!r.mp_esc_id;

      const payrollStatus = hasGeneratedPayroll
        ? r.ps_code
        : "NOT_GENERATED";

      const monthlyCtc = configured
        ? Number(r.esc_monthly_ctc)
        : null;

      const earnings = configured
        ? round2(r.earnings_monthly)
        : null;

      const isLocked = r.epl_is_locked === true;
      const deductions = configured ? Number(r.deductions_monthly) : null;
      const netSalary = configured ? round2(earnings - deductions) : null;

      return {
        pr_id: r.pr_id,
        emp_id: r.emp_id,

        name: `${r.pr_first_name || ""} ${
          r.pr_last_name || ""
        }`.trim(),

        department_id: r.department_id,
        department_name: r.department_name,

        joining_date: r.joining_date,
        leaving_date: r.leaving_date,

        // Monthly payroll lock status
        epl_is_locked: isLocked,

        // Annual salary configuration status
        salary_config_status: configured
          ? "CONFIGURED"
          : "NOT_CONFIGURED",

        salary_config: configured
          ? {
              esc_id: r.esc_id,
              annual_ctc: Number(r.esc_annual_ctc),
              monthly_ctc: monthlyCtc,
              effective_from: r.esc_effective_from,
              effective_to: r.esc_effective_to,
              is_current: r.esc_is_current,
              component_count: r.component_count,
              earnings_monthly: earnings,
              deductions_monthly: round2(
                r.deductions_monthly
              ),
              unallocated_monthly: round2(
                monthlyCtc - earnings
              ),
              is_balanced:
                Math.abs(monthlyCtc - earnings) < 0.01,
            }
          : null,

        // Monthly configuration status
        monthly_configuration_status: monthlyConfigured
          ? "CONFIGURED"
          : "NOT_CONFIGURED",

        monthly_configuration: {
          is_configured: monthlyConfigured,
          status: monthlyConfigured
            ? "CONFIGURED"
            : "NOT_CONFIGURED",
          mp_id: r.mp_id || null,
          configuration_time: r.mp_configuration_time,
        },

        // Actual payroll generation status
        payroll_status: payrollStatus,
        net_salary: netSalary,
        saved_draft: r.pd_id
          ? {
              pd_id: r.pd_id,
              last_change: r.draft_last_change,
              save_date: r.draft_save_date,
            }
          : null,

        payroll: hasGeneratedPayroll
          ? {
              mp_id: r.mp_id,
              gross_salary: Number(r.mp_gross_salary),
              total_deductions: Number(
                r.mp_total_deductions
              ),
              net_salary: Number(r.mp_net_salary),
              paid_days: Number(r.mp_paid_days),
              lop_days: Number(r.mp_lop_days),
              payment_status: r.mp_payment_status,
              payment_date: r.mp_payment_date,
              mp_payroll_run_date:
                r.ps_code === "DRAFT" ? null : r.mp_payroll_run_date,
            }
          : null,

        // Locked employees cannot generate payroll
        ready_to_generate:
          monthEnded &&
          configured &&
          r.component_count > 0 &&
          payrollStatus === "NOT_GENERATED" &&
          !isLocked,
      };
    });

    // --------------------------------------------------
    // Summary: calculated before search and filters
    // --------------------------------------------------
    const count = (test) => data.filter(test).length;

    const summary = {
      total_employees: data.length,

      configured: count(
        (d) => d.salary_config_status === "CONFIGURED"
      ),

      not_configured: count(
        (d) => d.salary_config_status === "NOT_CONFIGURED"
      ),

      monthly_configured: count(
        (d) =>
          d.monthly_configuration_status === "CONFIGURED"
      ),

      monthly_not_configured: count(
        (d) =>
          d.monthly_configuration_status === "NOT_CONFIGURED"
      ),

      not_generated: count(
        (d) => d.payroll_status === "NOT_GENERATED"
      ),

      draft: count(
        (d) => d.payroll_status === "DRAFT"
      ),

      released: count(
        (d) => d.payroll_status === "RELEASED"
      ),

      ready_to_generate: count(
        (d) => d.ready_to_generate
      ),

      payment_paid: count(
        (d) =>
          d.payroll &&
          d.payroll.payment_status === "PAID"
      ),

      payment_pending: count(
        (d) =>
          d.payroll &&
          d.payroll.payment_status === "PENDING"
      ),

      payment_failed: count(
        (d) =>
          d.payroll &&
          d.payroll.payment_status === "FAILED"
      ),
    };

    // --------------------------------------------------
    // Apply filters
    // --------------------------------------------------
    if (configFilter) {
      data = data.filter(
        (d) => d.salary_config_status === configFilter
      );
    }

    if (monthlyConfigFilter) {
      data = data.filter(
        (d) =>
          d.monthly_configuration_status ===
          monthlyConfigFilter
      );
    }

    if (payrollFilter) {
      data = data.filter(
        (d) => d.payroll_status === payrollFilter
      );
    }

    if (search) {
      data = data.filter(
        (d) =>
          String(d.emp_id || "")
            .toLowerCase()
            .includes(search) ||
          d.name
            .toLowerCase()
            .replace(/\s+/g, " ")
            .includes(search)
      );
    }

    // --------------------------------------------------
    // Final response
    // --------------------------------------------------
    return res.status(200).json({
      success: true,
      message: "Employee payroll status fetched successfully",

      period: {
        year,
        month,
        from,
        to,
        month_ended: monthEnded,
      },

      summary,

      total: data.length,

      data,
    });

  } catch (error) {
    return sendError(
      res,
      error,
      "Failed to fetch employee payroll status"
    );
  }
};



exports.employeeMonth = async (req, res) => {
  try {

    console.log('-------------------------------------------------------------------------------------------')
    const prId = parseId(req.query.pr_id, "pr_id");
    const month = parseMonth(req.query.month);
    const year = parseYear(req.query.year);
    const { from, to, totalDays } = buildPeriod(year, month);
    const monthEnded = to < todayIst();

    const employee = await Personal.findByPk(prId, {
      attributes: ["pr_id", "pr_first_name", "pr_last_name", "pr_email"],
    });
    if (!employee) throw new ApiError(404, "Employee not found");

    const org = await db.Organizations.findOne({
      where: { pr_id: prId, or_emp_id: { [Op.ne]: null } },
      order: [["or_id", "DESC"]],
    });
    const empId = org && org.or_emp_id ? String(org.or_emp_id).trim() : null;

    const statuses = await loadStatuses();

    const config = await findConfig(prId, from, to);
    let items = [];
    let salaryStructure = null;

    if (config) {
      items = await loadConfigItems(config.esc_id);

      const earnings = round2(
        items.filter((i) => i.type === "EARNING").reduce((sum, i) => sum + i.monthly, 0)
      );
      const deductions = round2(
        items.filter((i) => i.type === "DEDUCTION").reduce((sum, i) => sum + i.monthly, 0)
      );
      const monthlyCtc = Number(config.esc_monthly_ctc);

      salaryStructure = {
        esc_id: config.esc_id,
        annual_ctc: Number(config.esc_annual_ctc),
        monthly_ctc: monthlyCtc,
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
          annual_amount: round2(i.monthly * 12),
        })),
        totals: {
          earnings_monthly: earnings,
          deductions_monthly: deductions,
          net_monthly: round2(earnings - deductions),
          unallocated_monthly: round2(monthlyCtc - earnings),
          is_balanced: Math.abs(monthlyCtc - earnings) < 0.01,
        },
      };
    }

    const adjustmentRows = await Adjustment.findAll({
      where: { esa_pr_id: prId, esa_payroll_month: month, esa_payroll_year: year },
      include: [{ model: Type, as: "componentType", attributes: ["pct_name"] }],
      order: [["esa_id", "ASC"]],
    });

    const adjustmentItems = adjustmentRows.map((a) => ({
      esa_id: a.esa_id,
      adjustment_type: a.esa_adjustment_type,
      label: titleCase(a.esa_adjustment_type),
      nature: a.componentType ? up(a.componentType.pct_name) : null,
      amount: Number(a.esa_amount),
      applied_amount: Number(a.esa_applied_amount),
      balance_amount: Number(a.esa_balance_amount),
      status: a.esa_status,
      reason: a.esa_reason,
      remarks: a.esa_remarks,
      mp_id: a.esa_mp_id,
    }));

    const sumOf = (list, field) => round2(list.reduce((sum, a) => sum + a[field], 0));
    const pendingList = adjustmentItems.filter((a) => a.status === "PENDING");
    const appliedList = adjustmentItems.filter((a) => a.status === "APPLIED");

    const adjustments = {
      items: adjustmentItems,
      totals: {
        pending_earning: sumOf(pendingList.filter((a) => a.nature === "EARNING"), "balance_amount"),
        pending_deduction: sumOf(pendingList.filter((a) => a.nature === "DEDUCTION"), "balance_amount"),
        applied_earning: sumOf(appliedList.filter((a) => a.nature === "EARNING"), "applied_amount"),
        applied_deduction: sumOf(appliedList.filter((a) => a.nature === "DEDUCTION"), "applied_amount"),
      },
    };

    const payrollRow = await Payroll.findOne({
      where: {
        mp_pr_id: prId,
        mp_year: year,
        mp_month: month,
        mp_ps_status: { [Op.ne]: statuses.CANCELLED },
      },
      order: [["mp_id", "DESC"]],
    });

    const cancelledPayrolls = await Payroll.findAll({
      where: { mp_pr_id: prId, mp_year: year, mp_month: month, mp_ps_status: statuses.CANCELLED },
      attributes: ["mp_id", "mp_cancel_reason", "mp_updated_at"],
      order: [["mp_id", "DESC"]],
      raw: true,
    });

    let payroll = null;
    let attendance = null;
    let attendanceSource = null;
    let payrollPreview = null;

    const hasGeneratedPayroll = !!payrollRow && !!payrollRow.mp_esc_id;
    if (hasGeneratedPayroll) {
      payroll = await loadOne(payrollRow.mp_id);
      attendanceSource = "PAYROLL";
      attendance = {
        total_days: Number(payrollRow.mp_total_days),
        weekly_off_days: Number(payrollRow.mp_weekly_off_days),
        holiday_days: Number(payrollRow.mp_holiday_days),
        working_days: Number(payrollRow.mp_working_days),
        worked_days: Number(payrollRow.mp_actual_worked_days),
        absent_days: Number(payrollRow.mp_absent_days),
        paid_leave_days: Number(payrollRow.mp_paid_leave_days),
        unpaid_leave_days: Number(payrollRow.mp_unpaid_leave_days),
        paid_days: Number(payrollRow.mp_paid_days),
        lop_days: Number(payrollRow.mp_lop_days),
      };
    } else {
      const attendanceEmpId = config ? String(config.esc_emp_id).trim() : empId;

      if (attendanceEmpId) {
        const att = await computeAttendance({ prId, empId: attendanceEmpId, from, to, totalDays });
        attendanceSource = "LIVE";
        attendance = {
          total_days: totalDays,
          weekly_off_days: att.weeklyOffDays,
          holiday_days: att.holidayDays,
          working_days: att.workingDays,
          worked_days: att.workedDays,
          absent_days: att.absentDays,
          paid_leave_days: att.paidLeaveDays,
          unpaid_leave_days: att.unpaidLeaveDays,
          paid_days: att.paidDays,
          lop_days: att.lopDays,
          attendance_records_found: att.recordCount,
        };

        if (config && items.length > 0 && att.recordCount > 0) {
          const regularLines = buildRegularLines(items, Number(config.esc_monthly_ctc), att);
          const adjustmentLines = await buildAdjustmentLines(prId, month, year);
          const lines = [...regularLines, ...adjustmentLines];
          const totals = computeTotals(lines);

          payrollPreview = {
            note: "Preview only. Nothing is saved until you generate the payroll",
            lines,
            totals: {
              total_earnings: totals.earnings,
              total_deductions: totals.deductions,
              gross_salary: totals.gross,
              net_salary: totals.net,
            },
          };
        }
      }
    }

    let stage;
    if (hasGeneratedPayroll) {
      stage = Object.keys(statuses).find((code) => statuses[code] === payrollRow.mp_ps_status);
    } else if (!config) {
      stage = "NOT_CONFIGURED";
    } else {
      stage = "NOT_GENERATED";
    }

    return res.status(200).json({
      success: true,
      message: "Employee month details fetched successfully",
      period: { year, month, from, to, month_ended: monthEnded },
      stage,
      ready_to_generate: monthEnded && !!config && items.length > 0 && !hasGeneratedPayroll,
      employee: {
        pr_id: employee.pr_id,
        emp_id: empId,
        name: `${employee.pr_first_name || ""} ${employee.pr_last_name || ""}`.trim(),
        email: employee.pr_email,
      },
      salary_structure: salaryStructure,
      adjustments,
      attendance_source: attendanceSource,
      attendance,
      payroll,
      payroll_preview: payrollPreview,
      cancelled_payrolls: cancelledPayrolls,
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch employee month details");
  }
};
exports.employeePayrollSummary = async (req, res) => {
  try {
    const prId = parseId(req.query.pr_id, "pr_id");
    const month = parseMonth(req.query.month);
    const year = parseYear(req.query.year);
    const { from, to, totalDays } = buildPeriod(year, month);
    const monthEnded = to < todayIst();

    // ---- Employee (personal) ----
    const employee = await Personal.findByPk(prId, {
      attributes: ["pr_id", "pr_first_name", "pr_last_name", "pr_email"],
    });
    if (!employee) throw new ApiError(404, "Employee not found");

    // ---- Latest org row ----
    const org = await db.Organizations.findOne({
      where: { pr_id: prId },
      order: [["or_id", "DESC"]],
    });

    const empId = org && org.or_emp_id ? String(org.or_emp_id).trim() : null;

    const officialEmail =
      (org && org.or_official_email && String(org.or_official_email).trim()) ||
      (employee.pr_email && String(employee.pr_email).trim()) ||
      null;

    const officialContact =
      (org && org.or_official_contact && String(org.or_official_contact).trim()) || null;

    // ---- Department ----
    let department = {
      department_id: org ? org.or_department_id : null,
      department_name: null,
    };
    if (org && org.or_department_id) {
      const dept = await db.DepartmentMaster.findByPk(org.or_department_id, {
        attributes: ["DepartmentId", "DepartmentName"],
      });
      if (dept) {
        department = {
          department_id: dept.DepartmentId,
          department_name: dept.DepartmentName,
        };
      }
    }

    const statuses = await loadStatuses();

    // ---- Salary config ----
    const config = await findConfig(prId, from, to);
    let items = [];
    let salaryStructure = null;

    if (config) {
      items = await loadConfigItems(config.esc_id);

      const earnings = round2(
        items.filter((i) => i.type === "EARNING").reduce((sum, i) => sum + i.monthly, 0)
      );
      const deductions = round2(
        items.filter((i) => i.type === "DEDUCTION").reduce((sum, i) => sum + i.monthly, 0)
      );
      const monthlyCtc = Number(config.esc_monthly_ctc);

      salaryStructure = {
        esc_id: config.esc_id,
        annual_ctc: Number(config.esc_annual_ctc),
        monthly_ctc: monthlyCtc,
        effective_from: config.esc_effective_from,
        effective_to: config.esc_effective_to,
        is_current: config.esc_is_current,
        source: "SALARY_CONFIGURATION",
        components: items.map((i) => {
          const effType = String(i.calcType || "").toUpperCase();
          const isPercentage = effType === "PERCENTAGE";

          // Is the config overriding the master default?
          const isOverridden =
            String(i.calcType || "").toUpperCase() !==
              String(i.defaultCalcType || "").toUpperCase() ||
            String(i.base || "").toUpperCase() !==
              String(i.defaultBase || "").toUpperCase() ||
            Number(i.value) !== Number(i.defaultValue);

          return {
            escd_id: i.escdId,
            pcm_id: i.pcmId,
            code: i.code,
            name: i.name,
            type: i.type,
            calculation_type: i.calcType,          // ✅ actual monthly ₹
            monthly_amount: i.monthly,
            // ---- master defaults ----
            default_calculation_type: i.defaultCalcType,
            default_calculation_base: i.defaultBase,
            default_value: i.defaultValue,

            // ---- override flag ----
            is_overridden: isOverridden,
          };
        }),
        totals: {
          earnings_monthly: earnings,
          deductions_monthly: deductions,
          net_monthly: round2(earnings - deductions),
          unallocated_monthly: round2(monthlyCtc - earnings),
          is_balanced: Math.abs(monthlyCtc - earnings) < 0.01,
        },
      };
    } else {
      // ---- Fallback: master catalog ----
      const masters = await Master.findAll({
        attributes: [
          "pcm_id",
          "pcm_code",
          "pcm_name",
          "pcm_calculation_type",
          "pcm_calculation_base",
          "pcm_value",
          "pcm_pct_id",
          "pcm_display_order",
          "pcm_is_active",
        ],
        where: { pcm_is_active: true },
        order: [["pcm_display_order", "ASC"]],
      });

      salaryStructure = {
        esc_id: null,
        annual_ctc: null,
        monthly_ctc: null,
        effective_from: null,
        effective_to: null,
        is_current: false,
        source: "PAYROLL_COMPONENT_MASTER",
        note: "No salary configuration found for this period. Showing payroll master components.",
        components: masters.map((m) => {
          const isPercentage =
            String(m.pcm_calculation_type || "").toUpperCase() === "PERCENTAGE";
          const rawValue = Number(m.pcm_value);
          return {
            pcm_id: m.pcm_id,
            code: m.pcm_code,
            name: m.pcm_name,
            type: null,
            pct_id: m.pcm_pct_id,

            calculation_type: m.pcm_calculation_type,
            calculation_base: m.pcm_calculation_base,
            percentage: isPercentage ? rawValue : null,
            value: rawValue,
            value_display: isPercentage
              ? `${rawValue}% of ${m.pcm_calculation_base || "GROSS"}`
              : `Fixed ₹${rawValue}`,
            amount: null,
            monthly_amount: null,
            annual_amount: null,

            default_calculation_type: m.pcm_calculation_type,
            default_calculation_base: m.pcm_calculation_base,
            default_value: rawValue,
            is_overridden: false,
          };
        }),
        totals: {
          earnings_monthly: null,
          deductions_monthly: null,
          net_monthly: null,
          unallocated_monthly: null,
          is_balanced: null,
        },
      };
    }

    // ---- Days info: prefer stored payroll, else live attendance ----
    const payrollRow = await Payroll.findOne({
      where: {
        mp_pr_id: prId,
        mp_year: year,
        mp_month: month,
        mp_ps_status: { [Op.ne]: statuses.CANCELLED },
      },
      order: [["mp_id", "DESC"]],
    });

    let days;
    let daysSource;
    let payrollStatus;

    if (payrollRow && payrollRow.mp_esc_id) {
      daysSource = "PAYROLL";
      payrollStatus = Object.keys(statuses).find(
        (code) => statuses[code] === payrollRow.mp_ps_status
      );
      days = {
        total_days: Number(payrollRow.mp_total_days),
        paid_days: Number(payrollRow.mp_paid_days),
        lop_days: Number(payrollRow.mp_lop_days),
        working_days: Number(payrollRow.mp_working_days),
        worked_days: Number(payrollRow.mp_actual_worked_days),
        absent_days: Number(payrollRow.mp_absent_days),
        paid_leave_days: Number(payrollRow.mp_paid_leave_days),
        unpaid_leave_days: Number(payrollRow.mp_unpaid_leave_days),
        weekly_off_days: Number(payrollRow.mp_weekly_off_days),
        holiday_days: Number(payrollRow.mp_holiday_days),
        payroll_id: payrollRow.mp_id,
      };
    } else {
      const attendanceEmpId = config ? String(config.esc_emp_id).trim() : empId;
      if (attendanceEmpId) {
        const att = await computeAttendance(
          { prId, empId: attendanceEmpId, from, to, totalDays }
        );
        daysSource = "LIVE";
        payrollStatus = "NOT_GENERATED";
        days = {
          total_days: totalDays,
          paid_days: att.paidDays,
          lop_days: att.lopDays,
          working_days: att.workingDays,
          worked_days: att.workedDays,
          absent_days: att.absentDays,
          paid_leave_days: att.paidLeaveDays,
          unpaid_leave_days: att.unpaidLeaveDays,
          weekly_off_days: att.weeklyOffDays,
          holiday_days: att.holidayDays,
          attendance_records_found: att.recordCount,
        };
      } else {
        daysSource = "NONE";
        payrollStatus = "NOT_GENERATED";
        days = {
          total_days: totalDays,
          paid_days: null,
          lop_days: null,
          working_days: null,
          worked_days: null,
          absent_days: null,
          paid_leave_days: null,
          unpaid_leave_days: null,
          weekly_off_days: null,
          holiday_days: null,
          note: "No emp_id found to compute attendance",
        };
      }
    }

    return res.status(200).json({
      success: true,
      message: "Employee payroll summary fetched successfully",
      period: {
        month,
        year,
        from,
        to,
        total_days: totalDays,
        month_ended: monthEnded,
      },
      employee: {
        pr_id: employee.pr_id,
        emp_id: empId,
        name: `${employee.pr_first_name || ""} ${employee.pr_last_name || ""}`.trim(),
        official_email: officialEmail,
        contact_number: officialContact,
        department,
      },
      payroll_status: payrollStatus,
      days_source: daysSource,
      days,
      salary_structure: salaryStructure,
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch employee payroll summary");
  }
};

withIstApiResponses(exports);

