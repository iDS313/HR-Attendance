
const { sequelize } = require("../db/SequelizeDB");
const db = require("../models");

const { Personal, EmpTaxDetails } = db;

// Normalize input values
const normalizeValue = (value) => {
  if (value === undefined) return undefined;

  if (value === null || String(value).trim() === "") {
    return null;
  }

  return String(value).trim().toUpperCase();
};

// Validate PAN, UAN and ESI
const validateTaxDetails = (data) => {
  if (
    data.etd_pan_number &&
    !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(data.etd_pan_number)
  ) {
    return "Invalid PAN number format";
  }

  if (
    data.etd_uan_number &&
    !/^\d{12}$/.test(data.etd_uan_number)
  ) {
    return "UAN number must contain exactly 12 digits";
  }

  if (
    data.etd_esi_number &&
    !/^\d{10}$/.test(data.etd_esi_number)
  ) {
    return "ESI number must contain exactly 10 digits";
  }

  return null;
};

// Validate employee ID
const getEmployeeId = (req) => {
  const employeeId = Number(req.params.employee_id);

  if (!Number.isInteger(employeeId) || employeeId <= 0) {
    return null;
  }

  return employeeId;
};

// Handle database errors
const handleDatabaseError = (error, res) => {
  console.error("Employee Tax Details Error:", error);

  if (error.name === "SequelizeUniqueConstraintError") {
    return res.status(409).json({
      success: false,
      message: "Tax details already exist",
      errors: error.errors?.map((item) => item.message) || [],
    });
  }

  if (error.name === "SequelizeForeignKeyConstraintError") {
    return res.status(400).json({
      success: false,
      message: "Invalid employee reference",
    });
  }

  if (error.name === "SequelizeValidationError") {
    return res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: error.errors?.map((item) => item.message) || [],
    });
  }

  return res.status(500).json({
    success: false,
    message: "Internal server error",
    error: error.message,
  });
};

// GET EMPLOYEE TAX DETAILS
// GET /api/employees/:employee_id/tax-details

exports.getEmployeeTaxDetails = async (req, res) => {
  try {
    const employeeId = getEmployeeId(req);

    if (!employeeId) {
      return res.status(400).json({
        success: false,
        message: "Invalid employee ID",
      });
    }

    // Check employee exists
    const employee = await Personal.findByPk(employeeId, {
      attributes: ["pr_id"],
    });

    if (!employee) {
      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }

    // Fetch tax details
    const taxDetails = await EmpTaxDetails.findByPk(employeeId, {
      attributes: [
        "pr_id",
        "etd_pan_number",
        "etd_uan_number",
        "etd_esi_number",
        "etd_created_at",
        "etd_updated_at",
        "etd_created_by",
        "etd_updated_by",
      ],
    });

    return res.status(200).json({
      success: true,
      message: taxDetails
        ? "Employee tax details fetched successfully"
        : "No tax details found",
      data: taxDetails || {
        pr_id: employeeId,
        etd_pan_number: null,
        etd_uan_number: null,
        etd_esi_number: null,
        etd_created_at: null,
        etd_updated_at: null,
        etd_created_by: null,
        etd_updated_by: null,
      },
    });
  } catch (error) {
    return handleDatabaseError(error, res);
  }
};

// CREATE / UPDATE EMPLOYEE TAX DETAILS
// PUT /api/employees/:employee_id/tax-details

exports.upsertEmployeeTaxDetails = async (req, res) => {
  let transaction;

  try {
    const employeeId = getEmployeeId(req);

    if (!employeeId) {
      return res.status(400).json({
        success: false,
        message: "Invalid employee ID",
      });
    }

    const body = req.body || {};

    // Normalize request data
    const data = {
      etd_pan_number: normalizeValue(body.etd_pan_number),
      etd_uan_number: normalizeValue(body.etd_uan_number),
      etd_esi_number: normalizeValue(body.etd_esi_number),
    };

    // Validate fields
    const validationError = validateTaxDetails(data);

    if (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError,
      });
    }

    const hasAtLeastOneField = Object.values(data).some(
      (value) => value !== undefined
    );

    if (!hasAtLeastOneField) {
      return res.status(400).json({
        success: false,
        message: "At least one tax detail field must be provided",
      });
    }

    transaction = await sequelize.transaction();

    // Check employee exists
    const employee = await Personal.findByPk(employeeId, {
      attributes: ["pr_id"],
      transaction,
    });

    if (!employee) {
      await transaction.rollback();
      transaction = null;

      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }

    // Find existing tax details using pr_id
    const existingRecord = await EmpTaxDetails.findByPk(employeeId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    // CREATE NEW RECORD
    if (!existingRecord) {
      const hasAtLeastOneValue = Object.values(data).some(
        (value) => value !== undefined && value !== null
      );

      if (!hasAtLeastOneValue) {
        await transaction.rollback();
        transaction = null;

        return res.status(400).json({
          success: false,
          message: "At least one tax detail is required",
        });
      }

      const now = new Date();

      const newRecord = await EmpTaxDetails.create(
        {
          pr_id: employeeId,
          etd_pan_number: data.etd_pan_number ?? null,
          etd_uan_number: data.etd_uan_number ?? null,
          etd_esi_number: data.etd_esi_number ?? null,
          etd_created_at: now,
          etd_updated_at: now,
          etd_created_by: null,
          etd_updated_by: null,
        },
        { transaction }
      );

      await transaction.commit();
      transaction = null;

      return res.status(201).json({
        success: true,
        message: "Employee tax details created successfully",
        data: newRecord,
      });
    }

    // UPDATE EXISTING RECORD
    const updateData = {};

    if (data.etd_pan_number !== undefined) {
      updateData.etd_pan_number = data.etd_pan_number;
    }

    if (data.etd_uan_number !== undefined) {
      updateData.etd_uan_number = data.etd_uan_number;
    }

    if (data.etd_esi_number !== undefined) {
      updateData.etd_esi_number = data.etd_esi_number;
    }

    updateData.etd_updated_at = new Date();
    updateData.etd_updated_by = null;

    await existingRecord.update(updateData, { transaction });

    await transaction.commit();
    transaction = null;

    return res.status(200).json({
      success: true,
      message: "Employee tax details updated successfully",
      data: existingRecord,
    });
  } catch (error) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }

    return handleDatabaseError(error, res);
  }
};
