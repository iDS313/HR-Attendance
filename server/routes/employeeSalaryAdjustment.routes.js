const express = require("express");
const router = express.Router();
const controller = require("../controllers/employeeSalaryAdjustment.controller");

// NOTE: no auth middleware for now (testing phase).

// Adjustment types with EARNING / DEDUCTION nature (must be above "/:id")
router.get("/types", controller.getTypes);

// Paginated list + totals
router.get("/", controller.getAll);

// Get one
router.get("/:id", controller.getById);

// Create
router.post("/", controller.create);

// Update
router.put("/:id", controller.update);

// Cancel / re-open
router.patch("/:id/status", controller.updateStatus);

module.exports = router;