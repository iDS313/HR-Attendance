const { Op } = require("sequelize");
const db = require("../models");

const PayrollComponentType = db.PayrollComponentType;

const sendError = (res, error, fallbackMessage) => {
  console.error(fallbackMessage, error);

  if (error.name === "SequelizeUniqueConstraintError") {
    return res.status(409).json({
      success: false,
      message: "Component type name already exists",
    });
  }

  return res.status(500).json({
    success: false,
    message: fallbackMessage,
    error: error.message,
  });
};

/*
 * =========================================================
 * LIST (paginated)
 * GET /api/payroll/component-types
 * ?page=1&limit=10&search=earn&is_active=true&sortBy=pct_id&sortOrder=ASC
 * =========================================================
 */
exports.getAll = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const offset = (page - 1) * limit;

    const allowedSort = ["pct_id", "pct_name", "pct_created_at"];
    const sortBy = allowedSort.includes(req.query.sortBy) ? req.query.sortBy : "pct_id";
    const sortOrder = String(req.query.sortOrder).toUpperCase() === "DESC" ? "DESC" : "ASC";

    const where = {};

    if (req.query.search && req.query.search.trim()) {
      where.pct_name = { [Op.iLike]: `%${req.query.search.trim()}%` };
    }

    if (req.query.is_active === "true" || req.query.is_active === "false") {
      where.pct_is_active = req.query.is_active === "true";
    }

    const { count, rows } = await PayrollComponentType.findAndCountAll({
      where,
      limit,
      offset,
      order: [[sortBy, sortOrder]],
    });

    return res.status(200).json({
      success: true,
      message: "Payroll component types fetched successfully",
      data: rows,
      pagination: {
        currentPage: page,
        totalItems: count,
        totalPages: Math.max(Math.ceil(count / limit), 1),
        limit,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll component types");
  }
};

/*
 * =========================================================
 * GET BY ID
 * GET /api/payroll/component-types/:id
 * =========================================================
 */
exports.getById = async (req, res) => {
  try {
    const record = await PayrollComponentType.findByPk(req.params.id);

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll component type not found" });
    }

    return res.status(200).json({ success: true, data: record });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll component type");
  }
};

/*
 * =========================================================
 * CREATE
 * POST /api/payroll/component-types
 * =========================================================
 */
exports.create = async (req, res) => {
  try {
    const { pct_name } = req.body;

    if (!pct_name || !pct_name.trim()) {
      return res.status(400).json({ success: false, message: "pct_name is required" });
    }
    if (pct_name.trim().length > 50) {
      return res
        .status(400)
        .json({ success: false, message: "pct_name must be at most 50 characters" });
    }

    const name = pct_name.trim();

    const existing = await PayrollComponentType.findOne({
      where: { pct_name: { [Op.iLike]: name } },
    });
    if (existing) {
      return res
        .status(409)
        .json({ success: false, message: "Component type name already exists" });
    }

    const record = await PayrollComponentType.create({
      pct_name: name,
      pct_is_active: true,
    });

    return res.status(201).json({
      success: true,
      message: "Payroll component type created successfully",
      data: record,
    });
  } catch (error) {
    return sendError(res, error, "Failed to create payroll component type");
  }
};

/*
 * =========================================================
 * UPDATE
 * PUT /api/payroll/component-types/:id
 * =========================================================
 */
exports.update = async (req, res) => {
  try {
    const record = await PayrollComponentType.findByPk(req.params.id);

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll component type not found" });
    }

    const { pct_name } = req.body;

    if (!pct_name || !pct_name.trim()) {
      return res.status(400).json({ success: false, message: "pct_name is required" });
    }
    if (pct_name.trim().length > 50) {
      return res
        .status(400)
        .json({ success: false, message: "pct_name must be at most 50 characters" });
    }

    const name = pct_name.trim();

    const duplicate = await PayrollComponentType.findOne({
      where: {
        pct_name: { [Op.iLike]: name },
        pct_id: { [Op.ne]: record.pct_id },
      },
    });
    if (duplicate) {
      return res
        .status(409)
        .json({ success: false, message: "Component type name already exists" });
    }

    record.pct_name = name;
    record.pct_updated_at = new Date();
    await record.save();

    return res.status(200).json({
      success: true,
      message: "Payroll component type updated successfully",
      data: record,
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payroll component type");
  }
};

/*
 * =========================================================
 * ACTIVE / INACTIVE
 * PATCH /api/payroll/component-types/:id/status
 * Body: { "is_active": true }  (if omitted, current value is toggled)
 * =========================================================
 */
exports.updateStatus = async (req, res) => {
  try {
    const record = await PayrollComponentType.findByPk(req.params.id);

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll component type not found" });
    }

    let { is_active } = req.body;

    if (is_active === undefined) {
      is_active = !record.pct_is_active;
    } else if (typeof is_active !== "boolean") {
      return res
        .status(400)
        .json({ success: false, message: "is_active must be true or false" });
    }

    record.pct_is_active = is_active;
    record.pct_updated_at = new Date();
    await record.save();

    return res.status(200).json({
      success: true,
      message: `Payroll component type ${is_active ? "activated" : "deactivated"} successfully`,
      data: record,
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payroll component type status");
  }
};