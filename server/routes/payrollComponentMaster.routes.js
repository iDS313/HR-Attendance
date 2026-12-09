const express = require("express");
const router = express.Router();
const controller = require("../controllers/payrollComponentMaster.controller");

// NOTE: no auth middleware for now (testing phase).

// Paginated list
router.get("/", controller.getAll);

// Get one
router.get("/:id", controller.getById);

// Create
router.post("/", controller.create);

// Update
router.put("/:id", controller.update);

// Active / Inactive
router.patch("/:id/status", controller.updateStatus);

module.exports = router;