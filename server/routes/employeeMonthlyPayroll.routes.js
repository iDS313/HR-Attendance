const express = require("express");
const router = express.Router();
const controller = require("../controllers/employeeMonthlyPayroll.controller");

// "/employee" must be declared before "/:id"
router.get("/employee", controller.getEmployeeMonth); // 1. fetch employee month (payroll or source tables)
router.post("/", controller.create);                   // 2. create an uncalculated monthly payroll record
router.put("/:id", controller.update);                 // 3. edit DRAFT payroll
router.get("/:id", controller.getById);                // 4. get payroll by id
router.post("/lock", controller.setLock);
router.post("/save-draft", controller.saveDraft);


module.exports = router;

// In app.js / server.js:
// app.use("/api/employee-monthly-payroll", require("./routes/employeeMonthlyPayroll.routes"));