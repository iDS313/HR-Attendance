const { Op } = require("sequelize");
const db = require("../models");

const PayrollStatus = db.PayrollStatus;

/*
 * These three statuses drive the payroll workflow
 * (DRAFT -> RELEASED, or CANCELLED), so they are protected:
 * they cannot be renamed or deactivated.
 */
const SYSTEM_CODES = ["DRAFT", "RELEASED", "CANCELLED"];

const sendError = (res, error, fallbackMessage) => {
  console.error(fallbackMessage, error);

  if (error.name === "SequelizeUniqueConstraintError") {
    return res.status(409).json({
      success: false,
      message: "Payroll status code already exists",
    });
  }

  return res.status(500).json({
    success: false,
    message: fallbackMessage,
    error: error.message,
  });
};

const validateCode = (value) => {
  if (!value || !String(value).trim()) {
    return "ps_code is required";
  }
  const code = String(value).trim();
  if (code.length > 20) {
    return "ps_code must be at most 20 characters";
  }
  if (!/^[A-Za-z_]+$/.test(code)) {
    return "ps_code can contain only letters and underscore";
  }
  return null;
};

/*
 * =========================================================
 * LIST (paginated)
 * GET /api/payroll/statuses
 * ?page=1&limit=10&search=dra&is_active=true&sortBy=ps_id&sortOrder=ASC
 * =========================================================
 */
exports.getAll = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const offset = (page - 1) * limit;

    const allowedSort = ["ps_id", "ps_code", "ps_created_at"];
    const sortBy = allowedSort.includes(req.query.sortBy) ? req.query.sortBy : "ps_id";
    const sortOrder = String(req.query.sortOrder).toUpperCase() === "DESC" ? "DESC" : "ASC";

    const where = {};

    if (req.query.search && req.query.search.trim()) {
      where.ps_code = { [Op.iLike]: `%${req.query.search.trim()}%` };
    }

    if (req.query.is_active === "true" || req.query.is_active === "false") {
      where.ps_is_active = req.query.is_active === "true";
    }

    const { count, rows } = await PayrollStatus.findAndCountAll({
      where,
      limit,
      offset,
      order: [[sortBy, sortOrder]],
    });

    return res.status(200).json({
      success: true,
      message: "Payroll statuses fetched successfully",
      data: rows.map((row) => ({
        ...row.toJSON(),
        is_system: SYSTEM_CODES.includes(row.ps_code),
      })),
      pagination: {
        currentPage: page,
        totalItems: count,
        totalPages: Math.max(Math.ceil(count / limit), 1),
        limit,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll statuses");
  }
};

/*
 * =========================================================
 * GET BY ID
 * GET /api/payroll/statuses/:id
 * =========================================================
 */
exports.getById = async (req, res) => {
  try {
    const record = await PayrollStatus.findByPk(req.params.id);

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll status not found" });
    }

    return res.status(200).json({
      success: true,
      data: { ...record.toJSON(), is_system: SYSTEM_CODES.includes(record.ps_code) },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll status");
  }
};

/*
 * =========================================================
 * CREATE
 * POST /api/payroll/statuses
 * =========================================================
 */
exports.create = async (req, res) => {
  try {
    const codeError = validateCode(req.body.ps_code);
    if (codeError) {
      return res.status(400).json({ success: false, message: codeError });
    }

    const code = String(req.body.ps_code).trim().toUpperCase();

    const existing = await PayrollStatus.findOne({ where: { ps_code: code } });
    if (existing) {
      return res
        .status(409)
        .json({ success: false, message: "Payroll status code already exists" });
    }

    const record = await PayrollStatus.create({
      ps_code: code,
      ps_is_active: true,
    });

    return res.status(201).json({
      success: true,
      message: "Payroll status created successfully",
      data: record,
    });
  } catch (error) {
    return sendError(res, error, "Failed to create payroll status");
  }
};

/*
 * =========================================================
 * UPDATE
 * PUT /api/payroll/statuses/:id
 * System statuses (DRAFT, RELEASED, CANCELLED) cannot be renamed.
 * =========================================================
 */
exports.update = async (req, res) => {
  try {
    const record = await PayrollStatus.findByPk(req.params.id);

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll status not found" });
    }

    if (SYSTEM_CODES.includes(record.ps_code)) {
      return res.status(403).json({
        success: false,
        message: `${record.ps_code} is a system status and cannot be changed`,
      });
    }

    const codeError = validateCode(req.body.ps_code);
    if (codeError) {
      return res.status(400).json({ success: false, message: codeError });
    }

    const code = String(req.body.ps_code).trim().toUpperCase();

    if (SYSTEM_CODES.includes(code)) {
      return res.status(409).json({
        success: false,
        message: `${code} is reserved for the system status`,
      });
    }

    const duplicate = await PayrollStatus.findOne({
      where: { ps_code: code, ps_id: { [Op.ne]: record.ps_id } },
    });
    if (duplicate) {
      return res
        .status(409)
        .json({ success: false, message: "Payroll status code already exists" });
    }

    record.ps_code = code;
    record.ps_updated_at = new Date();
    await record.save();

    return res.status(200).json({
      success: true,
      message: "Payroll status updated successfully",
      data: record,
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payroll status");
  }
};

/*
 * =========================================================
 * ACTIVE / INACTIVE
 * PATCH /api/payroll/statuses/:id/status
 * Body: { "is_active": true }  (if omitted, the current value is toggled)
 * System statuses cannot be deactivated.
 * =========================================================
 */
exports.updateStatus = async (req, res) => {
  try {
    const record = await PayrollStatus.findByPk(req.params.id);

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll status not found" });
    }

    let { is_active } = req.body;

    if (is_active === undefined) {
      is_active = !record.ps_is_active;
    } else if (typeof is_active !== "boolean") {
      return res
        .status(400)
        .json({ success: false, message: "is_active must be true or false" });
    }

    if (!is_active && SYSTEM_CODES.includes(record.ps_code)) {
      return res.status(403).json({
        success: false,
        message: `${record.ps_code} is a system status and cannot be deactivated`,
      });
    }

    record.ps_is_active = is_active;
    record.ps_updated_at = new Date();
    await record.save();

    return res.status(200).json({
      success: true,
      message: `Payroll status ${is_active ? "activated" : "deactivated"} successfully`,
      data: record,
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payroll status");
  }
};