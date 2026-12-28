const express = require("express");
const router = express.Router();
const controller = require("../controllers/employeeMonthlyPayroll.controller");

router.post("/set-lock", controller.setLock);

module.exports = router;
