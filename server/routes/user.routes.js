const express = require('express');
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { db } = require("../db/SequelizeDB");
const {
  add,
  loginController,
  logoutController,
  getAllEmployees,
  getAllEmployeesPaginated,
  getCountOfEmployees,
  updateUserActiveOrInActiveStatus,
  getEmployeesWithRoles,
  getAllActiveRoles,
  assignEmployeeRoles,
  getLoginActivityLogs,
} = require("../controllers/user.controllers");
const authMiddleware = require('../middlewares/authMiddleware');
require("dotenv").config();
const { sendPasswordResetOtp, resetPassword, changeMyPassword } = require("../controllers/password.controller")
const router = express.Router();


// Login Routes

router.post("/login", loginController);

router.post("/logout", authMiddleware, logoutController);

router.get("/login-activity",authMiddleware,getLoginActivityLogs);

router.get("/employees", authMiddleware, getAllEmployeesPaginated);

router.get("/employees/all", authMiddleware, getCountOfEmployees);

router.put(
  "/users/:id/status",authMiddleware,
  updateUserActiveOrInActiveStatus
);
// Change Password

router.get("/roles/employees", getEmployeesWithRoles);

router.get("/roles", getAllActiveRoles);

router.put(
  "/roles/employee/:pr_id",
  authMiddleware,
  assignEmployeeRoles
);

router.post("/forgot-password", sendPasswordResetOtp);
router.post("/reset-password", resetPassword);

router.post(
  "/change-password",
  authMiddleware,
  changeMyPassword
);


module.exports = router;