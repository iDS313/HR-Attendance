const { Op } = require("sequelize");
const db = require("../models");

const PayrollComponentMaster = db.PayrollComponentMaster;
const PayrollComponentType = db.PayrollComponentType;

const CALC_TYPES = ["FIXED", "PERCENTAGE"];
const CALC_BASES = ["BASIC", "GROSS", "CTC"];

const typeInclude = {
  model: PayrollComponentType,
  as: "componentType",
  attributes: ["pct_id", "pct_name", "pct_is_active"],
};

const sendError = (res, error, fallbackMessage) => {
  console.error(fallbackMessage, error);

  if (error.name === "SequelizeUniqueConstraintError") {
    return res.status(409).json({
      success: false,
      message: "Component code already exists",
    });
  }

  return res.status(500).json({
    success: false,
    message: fallbackMessage,
    error: error.message,
  });
};

/*
 * Validates the calculation rules and returns an error string, or null.
 *  - FIXED       -> base must be empty, value is an amount (>= 0)
 *  - PERCENTAGE  -> base is required (BASIC / GROSS / CTC), value is 0 to 100
 *  - a component cannot use itself as its own base
 */
const validateCalculation = ({ code, type, base, value }) => {
  if (!CALC_TYPES.includes(type)) {
    return "pcm_calculation_type must be FIXED or PERCENTAGE";
  }

  if (value === null || value === undefined || value === "" || isNaN(Number(value))) {
    return "pcm_value must be a number";
  }
  if (Number(value) < 0) {
    return "pcm_value cannot be negative";
  }
  if (Number(value) > 99999999.99) {
    return "pcm_value is too large";
  }

  if (type === "PERCENTAGE") {
    if (!base) {
      return "pcm_calculation_base is required for PERCENTAGE (BASIC, GROSS or CTC)";
    }
    if (!CALC_BASES.includes(base)) {
      return "pcm_calculation_base must be BASIC, GROSS or CTC";
    }
    if (Number(value) > 100) {
      return "pcm_value must be between 0 and 100 for PERCENTAGE";
    }
    if (base === code) {
      return "A component cannot use itself as its calculation base";
    }
  }

  return null;
};

/*
 * =========================================================
 * LIST (paginated)
 * GET /api/payroll/components
 * ?page=1&limit=10&search=basic&pct_id=1&is_active=true
 *  &calculation_type=FIXED&sortBy=pcm_display_order&sortOrder=ASC
 * =========================================================
 */
exports.getAll = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const offset = (page - 1) * limit;

    const allowedSort = [
      "pcm_id",
      "pcm_code",
      "pcm_name",
      "pcm_display_order",
      "pcm_created_at",
    ];
    const sortBy = allowedSort.includes(req.query.sortBy)
      ? req.query.sortBy
      : "pcm_display_order";
    const sortOrder = String(req.query.sortOrder).toUpperCase() === "DESC" ? "DESC" : "ASC";

    const where = {};

    if (req.query.search && req.query.search.trim()) {
      const term = `%${req.query.search.trim()}%`;
      where[Op.or] = [
        { pcm_code: { [Op.iLike]: term } },
        { pcm_name: { [Op.iLike]: term } },
      ];
    }

    if (req.query.pct_id && !isNaN(parseInt(req.query.pct_id, 10))) {
      where.pcm_pct_id = parseInt(req.query.pct_id, 10);
    }

    if (req.query.is_active === "true" || req.query.is_active === "false") {
      where.pcm_is_active = req.query.is_active === "true";
    }

    if (CALC_TYPES.includes(String(req.query.calculation_type).toUpperCase())) {
      where.pcm_calculation_type = String(req.query.calculation_type).toUpperCase();
    }

    const { count, rows } = await PayrollComponentMaster.findAndCountAll({
      where,
      include: [typeInclude],
      limit,
      offset,
      order: [
        [sortBy, sortOrder],
        ["pcm_id", "ASC"],
      ],
    });

    return res.status(200).json({
      success: true,
      message: "Payroll components fetched successfully",
      data: rows,
      pagination: {
        currentPage: page,
        totalItems: count,
        totalPages: Math.max(Math.ceil(count / limit), 1),
        limit,
      },
    });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll components");
  }
};

/*
 * =========================================================
 * GET BY ID
 * GET /api/payroll/components/:id
 * =========================================================
 */
exports.getById = async (req, res) => {
  try {
    const record = await PayrollComponentMaster.findByPk(req.params.id, {
      include: [typeInclude],
    });

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll component not found" });
    }

    return res.status(200).json({ success: true, data: record });
  } catch (error) {
    return sendError(res, error, "Failed to fetch payroll component");
  }
};

/*
 * =========================================================
 * CREATE
 * POST /api/payroll/components
 * =========================================================
 */
exports.create = async (req, res) => {
  try {
    const {
      pcm_code,
      pcm_name,
      pcm_pct_id,
      pcm_calculation_type,
      pcm_calculation_base,
      pcm_value,
      pcm_display_order,
      pcm_created_by,
    } = req.body;

    if (!pcm_code || !String(pcm_code).trim()) {
      return res.status(400).json({ success: false, message: "pcm_code is required" });
    }
    if (String(pcm_code).trim().length > 30) {
      return res
        .status(400)
        .json({ success: false, message: "pcm_code must be at most 30 characters" });
    }
    if (!/^[A-Za-z0-9_]+$/.test(String(pcm_code).trim())) {
      return res.status(400).json({
        success: false,
        message: "pcm_code can contain only letters, numbers and underscore",
      });
    }
    if (!pcm_name || !String(pcm_name).trim()) {
      return res.status(400).json({ success: false, message: "pcm_name is required" });
    }
    if (String(pcm_name).trim().length > 100) {
      return res
        .status(400)
        .json({ success: false, message: "pcm_name must be at most 100 characters" });
    }
    if (!pcm_pct_id || isNaN(parseInt(pcm_pct_id, 10))) {
      return res.status(400).json({ success: false, message: "pcm_pct_id is required" });
    }

    const code = String(pcm_code).trim().toUpperCase();
    const calcType = String(pcm_calculation_type || "FIXED").trim().toUpperCase();
    const calcBase =
      calcType === "PERCENTAGE" && pcm_calculation_base
        ? String(pcm_calculation_base).trim().toUpperCase()
        : null;
    const value = pcm_value === undefined ? 0 : pcm_value;

    const calcError = validateCalculation({
      code,
      type: calcType,
      base: calcBase,
      value,
    });
    if (calcError) {
      return res.status(400).json({ success: false, message: calcError });
    }

    const componentType = await PayrollComponentType.findByPk(parseInt(pcm_pct_id, 10));
    if (!componentType) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid pcm_pct_id: component type not found" });
    }
    if (!componentType.pct_is_active) {
      return res
        .status(400)
        .json({ success: false, message: "Selected component type is inactive" });
    }

    const existing = await PayrollComponentMaster.findOne({ where: { pcm_code: code } });
    if (existing) {
      return res
        .status(409)
        .json({ success: false, message: "Component code already exists" });
    }

    // Display order: use the given one, otherwise put it at the end
    let displayOrder = parseInt(pcm_display_order, 10);
    if (isNaN(displayOrder) || displayOrder < 1) {
      const maxOrder = await PayrollComponentMaster.max("pcm_display_order");
      displayOrder = (maxOrder || 0) + 1;
    }

    const record = await PayrollComponentMaster.create({
      pcm_code: code,
      pcm_name: String(pcm_name).trim(),
      pcm_pct_id: componentType.pct_id,
      pcm_calculation_type: calcType,
      pcm_calculation_base: calcBase,
      pcm_value: Number(value),
      pcm_display_order: displayOrder,
      pcm_is_active: true,
      pcm_created_by: pcm_created_by || null,
    });

    const created = await PayrollComponentMaster.findByPk(record.pcm_id, {
      include: [typeInclude],
    });

    return res.status(201).json({
      success: true,
      message: "Payroll component created successfully",
      data: created,
    });
  } catch (error) {
    return sendError(res, error, "Failed to create payroll component");
  }
};

/*
 * =========================================================
 * UPDATE
 * PUT /api/payroll/components/:id
 * pcm_code cannot be changed after creation (it is used in
 * payroll calculation and as a calculation base).
 * =========================================================
 */
exports.update = async (req, res) => {
  try {
    const record = await PayrollComponentMaster.findByPk(req.params.id);

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll component not found" });
    }

    const {
      pcm_name,
      pcm_pct_id,
      pcm_calculation_type,
      pcm_calculation_base,
      pcm_value,
      pcm_display_order,
      pcm_updated_by,
    } = req.body;

    if (pcm_name !== undefined) {
      if (!String(pcm_name).trim()) {
        return res.status(400).json({ success: false, message: "pcm_name cannot be empty" });
      }
      if (String(pcm_name).trim().length > 100) {
        return res
          .status(400)
          .json({ success: false, message: "pcm_name must be at most 100 characters" });
      }
      record.pcm_name = String(pcm_name).trim();
    }

    if (pcm_pct_id !== undefined && Number(pcm_pct_id) !== record.pcm_pct_id) {
      const componentType = await PayrollComponentType.findByPk(parseInt(pcm_pct_id, 10));
      if (!componentType) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid pcm_pct_id: component type not found" });
      }
      if (!componentType.pct_is_active) {
        return res
          .status(400)
          .json({ success: false, message: "Selected component type is inactive" });
      }
      record.pcm_pct_id = componentType.pct_id;
    }

    // Merge with current values, then validate the calculation as a whole
    const calcType =
      pcm_calculation_type !== undefined
        ? String(pcm_calculation_type).trim().toUpperCase()
        : record.pcm_calculation_type;

    let calcBase;
    if (calcType === "FIXED") {
      calcBase = null;
    } else if (pcm_calculation_base !== undefined) {
      calcBase = pcm_calculation_base ? String(pcm_calculation_base).trim().toUpperCase() : null;
    } else {
      calcBase = record.pcm_calculation_base;
    }

    const value = pcm_value !== undefined ? pcm_value : record.pcm_value;

    const calcError = validateCalculation({
      code: record.pcm_code,
      type: calcType,
      base: calcBase,
      value,
    });
    if (calcError) {
      return res.status(400).json({ success: false, message: calcError });
    }

    record.pcm_calculation_type = calcType;
    record.pcm_calculation_base = calcBase;
    record.pcm_value = Number(value);

    if (pcm_display_order !== undefined) {
      const order = parseInt(pcm_display_order, 10);
      if (isNaN(order) || order < 1) {
        return res
          .status(400)
          .json({ success: false, message: "pcm_display_order must be 1 or greater" });
      }
      record.pcm_display_order = order;
    }

    record.pcm_updated_by = pcm_updated_by || null;
    record.pcm_updated_at = new Date();
    await record.save();

    const updated = await PayrollComponentMaster.findByPk(record.pcm_id, {
      include: [typeInclude],
    });

    return res.status(200).json({
      success: true,
      message: "Payroll component updated successfully",
      data: updated,
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payroll component");
  }
};

/*
 * =========================================================
 * ACTIVE / INACTIVE
 * PATCH /api/payroll/components/:id/status
 * Body: { "is_active": true, "updated_by": 101 }
 * (if is_active is omitted, the current value is toggled)
 * =========================================================
 */
exports.updateStatus = async (req, res) => {
  try {
    const record = await PayrollComponentMaster.findByPk(req.params.id, {
      include: [typeInclude],
    });

    if (!record) {
      return res
        .status(404)
        .json({ success: false, message: "Payroll component not found" });
    }

    let { is_active, updated_by } = req.body;

    if (is_active === undefined) {
      is_active = !record.pcm_is_active;
    } else if (typeof is_active !== "boolean") {
      return res
        .status(400)
        .json({ success: false, message: "is_active must be true or false" });
    }

    if (is_active && record.componentType && !record.componentType.pct_is_active) {
      return res.status(400).json({
        success: false,
        message: "Cannot activate: the component type is inactive",
      });
    }

    record.pcm_is_active = is_active;
    record.pcm_updated_by = updated_by || null;
    record.pcm_updated_at = new Date();
    await record.save();

    return res.status(200).json({
      success: true,
      message: `Payroll component ${is_active ? "activated" : "deactivated"} successfully`,
      data: record,
    });
  } catch (error) {
    return sendError(res, error, "Failed to update payroll component status");
  }
};