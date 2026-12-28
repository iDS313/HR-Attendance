
const express = require("express");
const router = express.Router();
const controller = require("../controllers/monthlyPayroll.controller");

router.get("/", controller.getAll);
router.get("/periods", controller.getPayrollPeriods);

router.get("/employee-status", controller.employeeStatus);
router.get("/employee-month", controller.employeeMonth);

router.get("/employee-payroll-summary",controller.employeePayrollSummary);

router.post("/generate", controller.generate);
router.post("/release", controller.releaseBulk);

// Dynamic ID routes — keep after specific routes
router.get("/:id", controller.getById);
router.put("/:id", controller.updateRemarks);
router.post("/:id/regenerate", controller.regenerate);
router.put("/:id/details/:mpdId", controller.updateDetail);
router.post("/:id/release", controller.release);
router.post("/:id/cancel", controller.cancel);
router.patch("/:id/payment", controller.updatePayment);

module.exports = router;
