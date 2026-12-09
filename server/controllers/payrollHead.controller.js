
const { Op, fn, col, where } = require("sequelize");
const db = require("../models");

const PayrollHead = db.PayrollHeadMaster;

const TYPES = ["EARNING", "DEDUCTION"];
const CALC_TYPES = ["PERCENTAGE", "FIXED"];
const BASED_ON = ["CTC_ANNUAL", "BASIC", "GROSS", "TAXABLE", "MONTHLY"];

const userId = (req) => req.user?.id || req.user?.pr_id || null;

// Validation
function validate(b) {
  const errors = [];

  if (!b.ph_name || !String(b.ph_name).trim()) {
    errors.push("Name is required");
  }

  if (!TYPES.includes(b.ph_type)) {
    errors.push("Type must be EARNING or DEDUCTION");
  }

  if (!CALC_TYPES.includes(b.ph_calc_type)) {
    errors.push("Calculation type must be PERCENTAGE or FIXED");
  }

  const v = Number(b.ph_value);

  if (
    b.ph_value === "" ||
    b.ph_value === null ||
    b.ph_value === undefined ||
    Number.isNaN(v) ||
    v < 0
  ) {
    errors.push("Value must be a number >= 0");
  } else if (b.ph_calc_type === "PERCENTAGE" && v > 100) {
    errors.push("Percentage cannot exceed 100");
  }

  // Based On is optional
  if (b.ph_based_on && !BASED_ON.includes(b.ph_based_on)) {
    errors.push("Invalid 'Based On' value");
  }

  return errors;
}

// Earnings: CTC_ANNUAL or GROSS
// Deductions: BASIC / GROSS / TAXABLE / MONTHLY
function checkBasedOn(type, basedOn) {
  if (!basedOn) return null;

  if (
    type === "EARNING" &&
    !["CTC_ANNUAL", "GROSS"].includes(basedOn)
  ) {
    return "Earning can be based only on CTC_ANNUAL or GROSS";
  }

  if (type === "DEDUCTION" && basedOn === "CTC_ANNUAL") {
    return "Deduction cannot be based on CTC_ANNUAL";
  }

  return null;
}

// Check duplicate name
async function nameExists(type, name, excludeId) {
  const cond = {
    ph_type: type,
    [Op.and]: [
      where(
        fn("LOWER", col("ph_name")),
        String(name).trim().toLowerCase()
      ),
    ],
  };

  if (excludeId) {
    cond.ph_id = { [Op.ne]: excludeId };
  }

  return !!(await PayrollHead.findOne({ where: cond }));
}

exports.list = async (req, res) => {
  try {
    const { type, search, status } = req.query;

    const cond = {};

    if (type) {
      const selectedType = String(type).toUpperCase();

      if (!TYPES.includes(selectedType)) {
        return res.status(400).json({
          success: false,
          message: "Type must be EARNING or DEDUCTION",
        });
      }

      cond.ph_type = selectedType;
    }

    if (status === "active") {
      cond.ph_is_active = true;
    } else if (status === "inactive") {
      cond.ph_is_active = false;
    } else if (status) {
      return res.status(400).json({
        success: false,
        message: "Status must be active or inactive",
      });
    }

    if (search && String(search).trim()) {
      cond.ph_name = {
        [Op.iLike]: `%${String(search).trim()}%`,
      };
    }

    const rows = await PayrollHead.findAll({
      where: cond,
      order: [
        ["ph_display_order", "ASC"],
        ["ph_id", "ASC"],
      ],
    });

    return res.status(200).json({
      success: true,
      message: "Payroll heads fetched successfully",
      total: rows.length,
      data: rows,
    });

  } catch (e) {
    console.error("List payroll heads error:", e);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch pay heads",
      error: e.message,
    });
  }
};


// ======================================================
// V2: GET ALL PAYROLL HEADS WITHOUT PAGINATION
// GET /api/payroll/heads/v2?type=EARNING&search=Basic&status=active
// ======================================================
exports.listV2 = async (req, res) => {
  try {
    const { type, search, status } = req.query;

    const cond = {};

    // Filter by type
    if (type) {
      const selectedType = String(type).toUpperCase();

      if (!TYPES.includes(selectedType)) {
        return res.status(400).json({
          success: false,
          message: "Type must be EARNING or DEDUCTION",
        });
      }

      cond.ph_type = selectedType;
    }

    // Filter by status
    if (status === "active") {
      cond.ph_is_active = true;
    } else if (status === "inactive") {
      cond.ph_is_active = false;
    } else if (status) {
      return res.status(400).json({
        success: false,
        message: "Status must be active or inactive",
      });
    }

    // Search by payroll head name
    if (search && String(search).trim() !== "") {
      cond.ph_name = {
        [Op.iLike]: `%${String(search).trim()}%`,
      };
    }

    // Fetch all matching records
    const rows = await PayrollHead.findAll({
      where: cond,
      order: [
        ["ph_display_order", "ASC"],
        ["ph_id", "ASC"],
      ],
    });

    return res.status(200).json({
      success: true,
      message: "Payroll heads fetched successfully",
      total: rows.length,
      data: rows,
      filters: {
        type: type ? String(type).toUpperCase() : null,
        search: search ? String(search).trim() : null,
        status: status || null,
      },
    });

  } catch (e) {
    console.error("List payroll heads V2 error:", e);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch pay heads",
      error: e.message,
    });
  }
};

// ======================================================
// GET PAYROLL HEAD BY ID
// GET /api/payroll/heads/:id
// ======================================================
exports.getById = async (req, res) => {
  try {
    const row = await PayrollHead.findByPk(req.params.id);

    if (!row) {
      return res.status(404).json({
        success: false,
        message: "Pay head not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: row,
    });

  } catch (e) {
    console.error("Get payroll head error:", e);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch pay head",
    });
  }
};

// ======================================================
// CREATE PAYROLL HEAD
// POST /api/payroll/heads
// ======================================================
exports.create = async (req, res) => {
  try {
    const b = req.body;

    const errors = validate(b);
    const basedErr = checkBasedOn(b.ph_type, b.ph_based_on);

    if (basedErr) {
      errors.push(basedErr);
    }

    if (errors.length) {
      return res.status(400).json({
        success: false,
        message: errors.join(", "),
      });
    }

    if (await nameExists(b.ph_type, b.ph_name)) {
      return res.status(409).json({
        success: false,
        message: "A pay head with this name already exists",
      });
    }

    const row = await PayrollHead.create({
      ph_code: b.ph_code
        ? String(b.ph_code).trim().toUpperCase()
        : null,

      ph_name: String(b.ph_name).trim(),
      ph_type: b.ph_type,
      ph_calc_type: b.ph_calc_type,
      ph_value: b.ph_value,
      ph_based_on: b.ph_based_on || null,
      ph_display_order: b.ph_display_order || 0,
      ph_is_active:
        b.ph_is_active !== undefined ? !!b.ph_is_active : true,

      ph_created_by: userId(req),
      ph_created_at: new Date(),
    });

    return res.status(201).json({
      success: true,
      message: "Pay head created",
      data: row,
    });

  } catch (e) {
    console.error("Create payroll head error:", e);

    return res.status(500).json({
      success: false,
      message: "Failed to create pay head",
      error: e.message,
    });
  }
};

// ======================================================
// UPDATE PAYROLL HEAD
// PUT /api/payroll/heads/:id
// ======================================================
exports.update = async (req, res) => {
  try {
    const row = await PayrollHead.findByPk(req.params.id);

    if (!row) {
      return res.status(404).json({
        success: false,
        message: "Pay head not found",
      });
    }

    const merged = {
      ...row.toJSON(),
      ...req.body,
    };

    const errors = validate(merged);
    const basedErr = checkBasedOn(
      merged.ph_type,
      merged.ph_based_on
    );

    if (basedErr) {
      errors.push(basedErr);
    }

    if (errors.length) {
      return res.status(400).json({
        success: false,
        message: errors.join(", "),
      });
    }

    if (
      await nameExists(
        merged.ph_type,
        merged.ph_name,
        row.ph_id
      )
    ) {
      return res.status(409).json({
        success: false,
        message: "A pay head with this name already exists",
      });
    }

    await row.update({
      ph_code: merged.ph_code
        ? String(merged.ph_code).trim().toUpperCase()
        : null,

      ph_name: String(merged.ph_name).trim(),
      ph_type: merged.ph_type,
      ph_calc_type: merged.ph_calc_type,
      ph_value: merged.ph_value,
      ph_based_on: merged.ph_based_on || null,
      ph_display_order: merged.ph_display_order,
      ph_is_active: !!merged.ph_is_active,

      ph_updated_by: userId(req),
      ph_updated_at: new Date(),
    });

    return res.status(200).json({
      success: true,
      message: "Pay head updated",
      data: row,
    });

  } catch (e) {
    console.error("Update payroll head error:", e);

    return res.status(500).json({
      success: false,
      message: "Failed to update pay head",
      error: e.message,
    });
  }
};

// ======================================================
// UPDATE PAYROLL HEAD STATUS
// PATCH /api/payroll/heads/:id/status
// body: { "ph_is_active": true }
// ======================================================
exports.setStatus = async (req, res) => {
  try {
    const row = await PayrollHead.findByPk(req.params.id);

    if (!row) {
      return res.status(404).json({
        success: false,
        message: "Pay head not found",
      });
    }

    if (typeof req.body.ph_is_active !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "ph_is_active (boolean) is required",
      });
    }

    await row.update({
      ph_is_active: req.body.ph_is_active,
      ph_updated_by: userId(req),
      ph_updated_at: new Date(),
    });

    return res.status(200).json({
      success: true,
      message: "Status updated",
      data: row,
    });

  } catch (e) {
    console.error("Update payroll head status error:", e);

    return res.status(500).json({
      success: false,
      message: "Failed to update status",
      error: e.message,
    });
  }
};
