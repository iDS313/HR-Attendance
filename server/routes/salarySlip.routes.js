const express = require("express");
const router = express.Router();

const {
  salarySlipPdfUpload,
  salarySlipPdfUploadMultiple,
} = require("../middlewares/salarySlipUpload");

const {
  getDepartmentEmployees,
  createSalarySlip,
  createMultipleSalarySlips,
  getSalarySlips,
  getSalarySlipsPaginated,
  getSalarySlipById,
  updateSalarySlip,
  deleteSalarySlip,
  getSalarySlipPdf,
  getDepartmentEmployeesSalarySlipsV2,
  getDepartmentEmployeesv2,
  bulkPublishSalarySlips,
} = require("../controllers/salarySlip.controller");

/* ---------------- STATIC / SPECIFIC ROUTES FIRST ---------------- */

// Employee dropdown
router.get("/department/:or_department_id/employees", getDepartmentEmployees);

// Create single
router.post("/", salarySlipPdfUpload, createSalarySlip);

// Create bulk
router.post("/bulk", salarySlipPdfUploadMultiple, createMultipleSalarySlips);

// Get all
router.get("/", getSalarySlips);

// ✅ Paginated MUST come BEFORE "/:id"
router.get("/paginated", getSalarySlipsPaginated);

router.get("/EmpyDepartpaginated_v2", getDepartmentEmployeesSalarySlipsV2);

router.get("/EmpyDepartment_v2", getDepartmentEmployeesv2);

/* ---------------- DYNAMIC ROUTES AFTER ---------------- */

// Get single
router.get("/:id", getSalarySlipById);

// Update
router.put("/:id", salarySlipPdfUpload, updateSalarySlip);

// Delete
router.delete("/:id", deleteSalarySlip);

// View PDF
router.get("/:id/file", getSalarySlipPdf);

router.patch("/bulk-publish", bulkPublishSalarySlips);

module.exports = router;