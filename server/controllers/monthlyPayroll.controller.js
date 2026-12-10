const { Op, QueryTypes, fn, col } = require("sequelize");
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
const BankAccount = db.BankAccount;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const PAYMENT_STATUSES = ["PENDING", "PAID", "FAILED"];
const MAX_AMOUNT = 999999999999.99;
const YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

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

const loadConfigItems = async (escId, transaction) => {
  const rows = await ConfigItem.findAll({
    where: { escd_esc_id: escId },
    include: [
      {
        model: Master,
        as: "payrollComponent",
        attributes: ["pcm_code", "pcm_name", "pcm_display_order"],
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
      calcType: r.escd_calculation_type,
      base: r.escd_calculation_base,
      value: Number(r.escd_value),
      monthly: Number(r.escd_monthly_amount),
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
  earnings.forEach((i) => earned.set(i.escdId, round2(i.monthly * factor)));

  const basicItem = earnings.find((i) => i.code === "BASIC");
  const basicEarned = basicItem ? earned.get(basicItem.escdId) : 0;
  const grossEarned = round2([...earned.values()].reduce((sum, v) => sum + v, 0));
  const ctcEarned = round2(monthlyCtc * factor);

  const lines = [];

  earnings.forEach((i) => lines.push(makeLine(i, earned.get(i.escdId), prorateNote)));

  deductions.forEach((i) => {
    let amount;
    let remarks = null;

    if (att.paidDays <= 0) {
      amount = 0;
      remarks = "No paid days in this period";
    } else if (i.calcType === "FIXED") {
      amount = i.monthly;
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
    const amount = round2(a.esa_balance_amount);
    return {
      mpd_pcm_id: null,
      mpd_component_code: `ADJ_${a.esa_adjustment_type}`,
      mpd_component_name: titleCase(a.esa_adjustment_type),
      mpd_component_type: up(a.componentType.pct_name),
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
  if (!config) throw new ApiError(422, "No salary configuration covers this period");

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
    mp_payroll_run_date: new Date(),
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

const releaseOne = (id, releasedBy) =>
  sequelize.transaction(async (t) => {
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

    await payroll.update(
      {
        mp_ps_status: statuses.RELEASED,
        mp_released_by: releasedBy,
        mp_released_at: new Date(),
        mp_updated_by: releasedBy,
        mp_updated_at: new Date(),
      },
      { transaction: t }
    );

    return payroll.mp_id;
  });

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
      throw new ApiError(404, "No employees with a salary configuration for this period");
    }

    const statuses = await loadStatuses();
    const created = [];
    const skipped = [];
    const failed = [];

    for (const prId of prIds) {
      try {
        const result = await sequelize.transaction(async (t) => {
          const existing = await Payroll.findOne({
            where: {
              mp_pr_id: prId,
              mp_year: year,
              mp_month: month,
              mp_ps_status: { [Op.ne]: statuses.CANCELLED },
            },
            transaction: t,
          });
          if (existing) throw new ApiError(409, `Payroll already exists (id ${existing.mp_id})`);

          return writePayroll(
            { prId, month, year, userId: createdBy, remarks, existing: null, statuses },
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

    return res.status(created.length > 0 ? 201 : 422).json({
      success: created.length > 0,
      message: `${created.length} payroll(s) created, ${skipped.length} skipped, ${failed.length} failed`,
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

    await releaseOne(id, releasedBy);

    return res.status(200).json({
      success: true,
      message: "Payroll released successfully",
      data: await loadOne(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to release payroll");
  }
};

exports.releaseBulk = async (req, res) => {
  try {
    const releasedBy = parseUserId(req.body.released_by, "released_by", true);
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
    const failed = [];

    for (const id of ids) {
      try {
        await releaseOne(id, releasedBy);
        released.push(id);
      } catch (error) {
        failed.push({ mp_id: id, reason: error.message });
      }
    }

    return res.status(released.length > 0 ? 200 : 422).json({
      success: released.length > 0,
      message: `${released.length} payroll(s) released, ${failed.length} failed`,
      data: { released, failed },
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