const express = require("express");
const router = express.Router();
const controller = require("../controllers/employeeSalaryConfiguration.controller");

// NOTE: no auth middleware for now (testing phase).

/* ---------- Header ---------- */
router.get("/", controller.getAll);                                   // paginated list
router.post("/preview", controller.preview);                          // calculate, nothing saved
router.get("/employee/:prId/current", controller.getCurrentByEmployee);
router.get("/configurations", controller.getAllConfigurations);
router.post("/", controller.create);                                  // header + components + overrides
router.get("/:id", controller.getById);                               // header + components + totals
router.put("/:id", controller.update);                                // header, optional replace-all components
router.patch("/:id/status", controller.updateStatus);                 // current / ended
router.post("/:id/recalculate", controller.recalculateConfig);

/* ---------- Items (components) ---------- */
router.get("/:id/components", controller.getComponents);              // paginated + totals
router.post("/:id/components", controller.addComponents);             // add one or many
router.put("/:id/components/:escdId", controller.updateComponent);    // override / reset
router.delete("/:id/components/:escdId", controller.removeComponent);

module.exports = router;