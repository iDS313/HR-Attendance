const { Op, fn, col } = require("sequelize");
const db = require("../models");

const Adjustment = db.EmployeeSalaryAdjustment;
const Personal = db.Personal;
const Type = db.PayrollComponentType;
const sequelize = db.sequelize;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const ADJUSTMENT_TYPES = {
  ADVANCE: null,
  ARREARS: "EARNING",
  DEDUCTION_REVERSAL: "EARNING",
  EXCESS_PAYMENT_RECOVERY: "DEDUCTION",
  BONUS_ARREARS: "EARNING",
  OTHER_EARNING: "EARNING",
  OTHER_DEDUCTION: "DEDUCTION",
};

const TYPE_CODES = Object.keys(ADJUSTMENT_TYPES);
const NATURES = ["EARNING", "DEDUCTION"];
const STATUSES = ["PENDING", "APPLIED", "CANCELLED"];
const MAX_AMOUNT = 999999999999.99;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const up = (v) => String(v).trim().toUpperCase();
const hasVal = (v) => v !== undefined && v !== null && v !== "";
const titleCase = (code) =>
  code
    .toLowerCase()
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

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

const parseType = (value) => {
  if (!hasVal(value)) throw new ApiError(400, "esa_adjustment_type is required");
  const type = up(value);
  if (!TYPE_CODES.includes(type)) {
    throw new ApiError(400, `esa_adjustment_type must be one of: ${TYPE_CODES.join(", ")}`);
  }
  return type;
};

const parseAmount = (value) => {
  if (!hasVal(value) || isNaN(Number(value))) throw new ApiError(400, "esa_amount must be a number");
  if (Number(value) <= 0) throw new ApiError(400, "esa_amount must be greater than zero");
  if (Number(value) > MAX_AMOUNT) throw new ApiError(400, "esa_amount is too large");
  return round2(value);
};

const parseMonth = (value) => {
  const n = parseInt(value, 10);
  if (isNaN(n) || n < 1 || n > 12) throw new ApiError(400, "esa_payroll_month must be between 1 and 12");
  return n;
};

const parseYear = (value) => {
  const n = parseInt(value, 10);
  if (isNaN(n) || n < 2000 || n > 2100) throw new ApiError(400, "esa_payroll_year must be between 2000 and 2100");
  return n;
};

const parseReason = (value) => {
  if (!hasVal(value) || !String(value).trim()) throw new ApiError(400, "esa_reason is required");
  return String(value).trim();
};

const sendError = (res, error, fallbackMessage) => {
  if (error instanceof ApiError) {
    return res.status(error.status).json({ success: false, message: error.message });
  }

  console.error(fallbackMessage, error);

  if (error.name === "SequelizeForeignKeyConstraintError") {
    return res.status(400).json({
      success: false,
      message: "Invalid reference: check the user id (created_by / updated_by) and other ids",
    });
  }

  return res.status(500).json({ success: false, message: fallbackMessage, error: error.message });
};

const empIdAttribute = [
  sequelize.literal(
    `(SELECT o.or_emp_id FROM organizations o
       WHERE o.pr_id = "EmployeeSalaryAdjustment"."esa_pr_id" AND o.or_emp_id IS NOT NULL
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

const typeInclude = {
  model: Type,
  as: "componentType",
  required: false,
  attributes: ["pct_id", "pct_name"],
};

const toApi = (row) => {
  const r = row.toJSON();
  r.adjustment_nature = r.componentType ? up(r.componentType.pct_name) : null;
  r.adjustment_label = titleCase(r.esa_adjustment_type);
  return r;
};

const loadOne = async (id) => {
  const row = await Adjustment.findByPk(id, {
    attributes: { include: [empIdAttribute] },
    include: [employeeInclude, typeInclude],
  });
  return row ? toApi(row) : null;
};

const resolveSide = async (type, pctInput, transaction) => {
  const fixed = ADJUSTMENT_TYPES[type];
  let pct;

  if (hasVal(pctInput)) {
    pct = await Type.findByPk(parseId(pctInput, "esa_pct_id"), { transaction });
    if (!pct) throw new ApiError(400, "Invalid esa_pct_id: component type not found");
  } else if (fixed) {
    pct = await Type.findOne({
      where: sequelize.where(fn("UPPER", col("pct_name")), fixed),
      transaction,
    });
    if (!pct) throw new ApiError(400, `Component type ${fixed} is not configured`);
  } else {
    throw new ApiError(400, "esa_pct_id is required for ADVANCE (Earning or Deduction)");
  }

  const nature = up(pct.pct_name);
  if (!NATURES.includes(nature)) {
    throw new ApiError(400, "esa_pct_id must be the Earning or Deduction component type");
  }
  if (!pct.pct_is_active) throw new ApiError(400, "Selected component type is inactive");
  if (fixed && fixed !== nature) {
    throw new ApiError(400, `${type} must use the ${fixed} component type`);
  }

  return pct;
};

exports.getTypes = async (req, res) => {
  try {
    const componentTypes = await Type.findAll({
      where: { pct_is_active: true },
      attributes: ["pct_id", "pct_name"],
      order: [["pct_id", "ASC"]],
    });

    return res.status(200).json({
      success: true,
      data: TYPE_CODES.map((code) => ({
        code,
        label: titleCase(code),
        fixed_nature: ADJUSTMENT_TYPES[code],
      })),
      component_types: componentTypes.filter((t) => NATURES.includes(up(t.pct_name))),
      statuses: STATUSES,
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch adjustment types");
  }
};

exports.getAll = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const offset = (page - 1) * limit;

    const sortOrder = String(req.query.sortOrder).toUpperCase() === "ASC" ? "ASC" : "DESC";
    const sortMap = {
      esa_id: [["esa_id", sortOrder]],
      esa_amount: [["esa_amount", sortOrder]],
      esa_created_at: [["esa_created_at", sortOrder]],
      payroll_period: [
        ["esa_payroll_year", sortOrder],
        ["esa_payroll_month", sortOrder],
      ],
    };
    const order = [...(sortMap[req.query.sortBy] || sortMap.payroll_period), ["esa_id", "DESC"]];

    const where = {};

    if (hasVal(req.query.pr_id)) where.esa_pr_id = parseId(req.query.pr_id, "pr_id");

    if (hasVal(req.query.status)) {
      const status = up(req.query.status);
      if (!STATUSES.includes(status)) {
        throw new ApiError(400, `status must be one of: ${STATUSES.join(", ")}`);
      }
      where.esa_status = status;
    }

    if (hasVal(req.query.month)) where.esa_payroll_month = parseMonth(req.query.month);
    if (hasVal(req.query.year)) where.esa_payroll_year = parseYear(req.query.year);

    if (hasVal(req.query.adjustment_type)) {
      const type = up(req.query.adjustment_type);
      if (!TYPE_CODES.includes(type)) {
        throw new ApiError(400, `adjustment_type must be one of: ${TYPE_CODES.join(", ")}`);
      }
      where.esa_adjustment_type = type;
    }

    if (hasVal(req.query.nature)) {
      const nature = up(req.query.nature);
      if (!NATURES.includes(nature)) throw new ApiError(400, "nature must be EARNING or DEDUCTION");
      where.esa_pct_id = {
        [Op.in]: sequelize.literal(
          `(SELECT pct_id FROM payroll_component_type WHERE UPPER(pct_name) = ${sequelize.escape(nature)})`
        ),
      };
    }

    if (req.query.search && req.query.search.trim()) {
      const term = req.query.search.trim();
      const like = sequelize.escape(`%${term}%`);
      where[Op.or] = [
        {
          esa_pr_id: {
            [Op.in]: sequelize.literal(
              `(SELECT p.pr_id FROM personal p WHERE p.pr_first_name ILIKE ${like} OR p.pr_last_name ILIKE ${like})`
            ),
          },
        },
        {
          esa_pr_id: {
            [Op.in]: sequelize.literal(
              `(SELECT o.pr_id FROM organizations o WHERE o.or_emp_id ILIKE ${like})`
            ),
          },
        },
        { esa_reason: { [Op.iLike]: `%${term}%` } },
      ];
    }

    const { count, rows } = await Adjustment.findAndCountAll({
      where,
      attributes: { include: [empIdAttribute] },
      include: [employeeInclude, typeInclude],
      limit,
      offset,
      order,
    });

    const t = await Adjustment.findOne({
      where,
      attributes: [
        [fn("COUNT", col("esa_id")), "total_records"],
        [fn("COALESCE", fn("SUM", col("esa_amount")), 0), "total_amount"],
        [fn("COALESCE", fn("SUM", col("esa_applied_amount")), 0), "total_applied"],
        [fn("COALESCE", fn("SUM", col("esa_balance_amount")), 0), "total_balance"],
      ],
      raw: true,
    });

    return res.status(200).json({
      success: true,
      message: "Salary adjustments fetched successfully",
      data: rows.map(toApi),
      totals: {
        total_records: Number(t.total_records) || 0,
        total_amount: round2(t.total_amount),
        total_applied: round2(t.total_applied),
        total_balance: round2(t.total_balance),
      },
      pagination: {
        currentPage: page,
        totalItems: count,
        totalPages: Math.max(Math.ceil(count / limit), 1),
        limit,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch salary adjustments");
  }
};

exports.getById = async (req, res) => {
  try {
    const data = await loadOne(parseId(req.params.id, "id"));

    if (!data) {
      return res.status(404).json({ success: false, message: "Salary adjustment not found" });
    }

    return res.status(200).json({ success: true, data });
  } catch (error) {
    return sendError(res, error, "Failed to fetch salary adjustment");
  }
};

exports.create = async (req, res) => {
  try {
    const prId = parseId(req.body.esa_pr_id, "esa_pr_id");
    const type = parseType(req.body.esa_adjustment_type);
    const amount = parseAmount(req.body.esa_amount);
    const month = parseMonth(req.body.esa_payroll_month);
    const year = parseYear(req.body.esa_payroll_year);
    const reason = parseReason(req.body.esa_reason);
    const createdBy = parseUserId(req.body.esa_created_by, "esa_created_by", true);
    const remarks = hasVal(req.body.esa_remarks) ? String(req.body.esa_remarks).trim() : null;

    const employee = await Personal.findByPk(prId);
    if (!employee) {
      return res.status(400).json({ success: false, message: "Invalid esa_pr_id: employee not found" });
    }
    if (employee.pr_is_active === false) {
      return res.status(400).json({ success: false, message: "Employee is inactive" });
    }

    const pct = await resolveSide(type, req.body.esa_pct_id);

    if (req.body.allow_duplicate !== true) {
      const duplicate = await Adjustment.findOne({
        where: {
          esa_pr_id: prId,
          esa_adjustment_type: type,
          esa_pct_id: pct.pct_id,
          esa_amount: amount,
          esa_payroll_month: month,
          esa_payroll_year: year,
          esa_status: "PENDING",
        },
      });
      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: `An identical pending adjustment already exists (id ${duplicate.esa_id}). Send "allow_duplicate": true to add it anyway`,
        });
      }
    }

    const record = await Adjustment.create({
      esa_pr_id: prId,
      esa_adjustment_type: type,
      esa_pct_id: pct.pct_id,
      esa_amount: amount,
      esa_applied_amount: 0,
      esa_balance_amount: amount,
      esa_payroll_month: month,
      esa_payroll_year: year,
      esa_status: "PENDING",
      esa_reason: reason,
      esa_remarks: remarks,
      esa_mp_id: null,
      esa_created_by: createdBy,
    });

    return res.status(201).json({
      success: true,
      message: "Salary adjustment created successfully",
      data: await loadOne(record.esa_id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to create salary adjustment");
  }
};

exports.update = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");

    const forbidden = [
      "esa_pr_id",
      "esa_status",
      "esa_applied_amount",
      "esa_balance_amount",
      "esa_mp_id",
    ].filter((f) => req.body[f] !== undefined);
    if (forbidden.length > 0) {
      return res.status(400).json({
        success: false,
        message: `${forbidden.join(", ")} cannot be changed here. Use the status API to cancel or re-open`,
      });
    }

    const coreFields = [
      "esa_adjustment_type",
      "esa_pct_id",
      "esa_amount",
      "esa_payroll_month",
      "esa_payroll_year",
    ];
    const textFields = ["esa_reason", "esa_remarks"];

    const providedCore = coreFields.filter((f) => req.body[f] !== undefined);
    const providedText = textFields.filter((f) => req.body[f] !== undefined);

    if (providedCore.length === 0 && providedText.length === 0) {
      return res.status(400).json({
        success: false,
        message: `Send at least one of: ${[...coreFields, ...textFields].join(", ")}`,
      });
    }

    const updatedBy = parseUserId(req.body.esa_updated_by, "esa_updated_by");

    await sequelize.transaction(async (t) => {
      const row = await Adjustment.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!row) throw new ApiError(404, "Salary adjustment not found");

      if (row.esa_status !== "PENDING") {
        throw new ApiError(409, `Only PENDING adjustments can be edited (this one is ${row.esa_status})`);
      }

      const partlyApplied = Number(row.esa_applied_amount) > 0 || row.esa_mp_id !== null;
      if (partlyApplied && providedCore.length > 0) {
        throw new ApiError(
          409,
          "Part of this adjustment is already applied in a payroll. Only esa_reason and esa_remarks can be changed"
        );
      }

      if (req.body.esa_adjustment_type !== undefined || req.body.esa_pct_id !== undefined) {
        const type =
          req.body.esa_adjustment_type !== undefined
            ? parseType(req.body.esa_adjustment_type)
            : row.esa_adjustment_type;
        let pctInput = req.body.esa_pct_id;
        if (pctInput === undefined && !ADJUSTMENT_TYPES[type]) pctInput = row.esa_pct_id;
        const pct = await resolveSide(type, pctInput, t);
        row.esa_adjustment_type = type;
        row.esa_pct_id = pct.pct_id;
      }

      if (req.body.esa_amount !== undefined) {
        const amount = parseAmount(req.body.esa_amount);
        row.esa_amount = amount;
        row.esa_balance_amount = round2(amount - Number(row.esa_applied_amount));
      }
      if (req.body.esa_payroll_month !== undefined) {
        row.esa_payroll_month = parseMonth(req.body.esa_payroll_month);
      }
      if (req.body.esa_payroll_year !== undefined) {
        row.esa_payroll_year = parseYear(req.body.esa_payroll_year);
      }
      if (req.body.esa_reason !== undefined) {
        row.esa_reason = parseReason(req.body.esa_reason);
      }
      if (req.body.esa_remarks !== undefined) {
        row.esa_remarks = hasVal(req.body.esa_remarks) ? String(req.body.esa_remarks).trim() : null;
      }

      row.esa_updated_by = updatedBy;
      row.esa_updated_at = new Date();
      await row.save({ transaction: t });
    });

    return res.status(200).json({
      success: true,
      message: "Salary adjustment updated successfully",
      data: await loadOne(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to update salary adjustment");
  }
};

exports.updateStatus = async (req, res) => {
  try {
    const id = parseId(req.params.id, "id");
    const updatedBy = parseUserId(req.body.updated_by, "updated_by");

    if (!hasVal(req.body.status)) {
      return res.status(400).json({ success: false, message: "status is required" });
    }

    const status = up(req.body.status);

    if (status === "APPLIED") {
      return res.status(400).json({
        success: false,
        message: "APPLIED is set automatically when payroll is released",
      });
    }
    if (!["PENDING", "CANCELLED"].includes(status)) {
      return res.status(400).json({ success: false, message: "status must be PENDING or CANCELLED" });
    }

    await sequelize.transaction(async (t) => {
      const row = await Adjustment.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!row) throw new ApiError(404, "Salary adjustment not found");

      if (row.esa_status === "APPLIED") {
        throw new ApiError(409, "An APPLIED adjustment is final and cannot be changed");
      }
      if (row.esa_status === status) {
        throw new ApiError(409, `Salary adjustment is already ${status}`);
      }
      if (status === "PENDING" && (Number(row.esa_applied_amount) > 0 || row.esa_mp_id !== null)) {
        throw new ApiError(409, "Cannot re-open: part of this adjustment was already applied in a payroll");
      }

      row.esa_status = status;

      if (hasVal(req.body.remarks)) {
        const note = `[${status}] ${String(req.body.remarks).trim()}`;
        row.esa_remarks = row.esa_remarks ? `${row.esa_remarks}\n${note}` : note;
      }

      row.esa_updated_by = updatedBy;
      row.esa_updated_at = new Date();
      await row.save({ transaction: t });
    });

    return res.status(200).json({
      success: true,
      message: `Salary adjustment ${status === "CANCELLED" ? "cancelled" : "re-opened"} successfully`,
      data: await loadOne(id),
    });
  } catch (error) {
    return sendError(res, error, "Failed to update salary adjustment status");
  }
};