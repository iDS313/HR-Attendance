
const path = require("path");
require("dotenv").config({ path: path.resolve(process.cwd(), ".env") });

const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");
const ZKLib = require("zklib-js");
const { Client } = require("pg");

const { connectDB, sequelize } = require("./db/SequelizeDB");
const db = require("./models");
const { initAudit, auditContext } = require("./audit");
// ==========================================
// VERIFY SHIFT ROSTER MODELS
// ==========================================

const requiredShiftModels = [
  "EmployeeShiftRoster",
  "EmployeeShiftRosterWeek",
  "EmployeeShiftRosterDays",
  "ShiftMaster",
  "Personal",
];

requiredShiftModels.forEach((modelName) => {
  if (!db[modelName]) {
    console.error(`❌ Missing Sequelize model: ${modelName}`);
  } else {
    console.log(`✅ Sequelize model registered: ${modelName}`);
  }
});

// ==========================================
// ROUTES
// ==========================================

const userRoutes = require("./routes/user.routes");
const employRoutes = require("./routes/employ.routes");
const profileRoutes = require("./routes/profile.routes");
const attendanceRoutes = require("./routes/attendance.routes");
const attendanceController = require("./controllers/attendance.controller");
const authMiddleware = require("./middlewares/authMiddleware");
const { isAdmin } = require("./middlewares/roleMiddleware");
const shiftRoutes = require("./routes/shifts.routes");
const reportingRoutes = require("./routes/reporting.routes");
const leavesRoutes = require("./routes/leave.routes");
const settingsRoutes = require("./routes/settings.routes");
const departmentRoutes = require("./routes/departmentRoutes");
const designationRoutes = require("./routes/designationRoutes");
const employeeTypeRoutes = require("./routes/employeeTypeRoutes");
const contactTypeRoutes = require("./routes/contactTypeRoutes");
const nationalityRoutes = require("./routes/nationalityRoutes");
const genderRoutes = require("./routes/genderRoutes");
const maritalStatusRoutes = require("./routes/maritalStatusRoutes");
const documentTypeRoutes = require("./routes/documentTypeRoutes");
const countryRoutes = require("./routes/countryRoutes");
const bloodGroupRoutes = require("./routes/bloodGroupRoutes");
const stateRoutes = require("./routes/stateRoutes");
const cityRoutes = require("./routes/cityRoutes");
const branchRoutes = require("./routes/branchRoutes");
const vendorTypeRoutes = require("./routes/vendorMasterRoutes");
const cronRoutes = require("./routes/cron.routes");
const vendorDetailsRoutes = require("./routes/vendorDetailsRoutes");
const dashboardRoutes = require("./routes/DashboardRoutes");
const holidayTypeRoutes = require("./routes/holidayTypeRoutes");
const degreeRoutes = require("./routes/degreeRoutes");
const cronJobsRoutes = require("./routes/cronJobs.routes");
const bankAccountTypeRoutes = require("./routes/bankAccountTypeRoutes");
const holidayRoutes = require("./routes/holidayRoutes");
const mobilePunchLogRoutes = require("./routes/activityLogRoutes");
const punchTypeRoutes = require("./routes/punchTypeRoutes");
const companyRoutes = require("./routes/CompanyRoutes");
const leaveTypeRoutes = require("./routes/leaveTypeRoutes");
const leaveStatusRoutes = require("./routes/LeaveStatusRoutes");
const leaveProcessRoutes = require("./routes/leaveProcessRoutes");
const leaveQuotaRoutes = require("./routes/LeaveQuotaRoutes");
const approvalWorkflowRoutes = require("./routes/approvalWorkflowRoutes");
const approvalRoutes = require("./routes/approvalRoutes");
require("./services/approvalRequestHandlers");
const salarySlipRoutes = require("./routes/salarySlip.routes");
const bulkEmployeeUploadRoutes = require("./routes/bulkEmployeeUpload.routes");
const hrSupportRoutes = require("./routes/hrSupport.routes");
const hrSupportRequestTypeRoutes = require("./routes/hrSupportRequestTypeRoutes");
const attendanceStatus = require("./routes/attendanceStatus.routes");
const employeeDetailsRoutes = require("./routes/employee.routes");
const attendanceRegularizationRoutes = require("./routes/attendanceRegularizationRoutes");
const empshiftRoutes = require("./routes/shiftRoutes");
const shiftRosterRoutes = require("./routes/shiftRosterRoutes");
const missingPunchRoutes = require("./routes/missingPunch.routes");
const absentAttendanceRoutes = require("./routes/absentAttendanceRoutes");
const relinkAbsent = require("./middlewares/relinkAbsent");
const halfDayAttendanceRoutes = require("./routes/halfDayAttendanceRoutes");
const missingPunchAttendanceRoutes = require("./routes/missingPunchAttendanceRoutes");
const lateEarlyAttendanceRoutes = require("./routes/lateEarlyAttendanceRoutes");const empTaxDetailsRoutes = require("./routes/empTaxDetails.routes");
const payrollComponentTypeRoutes = require("./routes/payrollComponentType.routes");
const payrollComponentMasterRoutes = require("./routes/payrollComponentMaster.routes");
const payrollStatusRoutes = require("./routes/payrollStatus.routes");
const employeeSalaryConfigurationRoutes = require("./routes/employeeSalaryConfiguration.routes");
const monthlyPayrollRoutes = require("./routes/monthlyPayroll.routes");
const monthlyPayrollController = require("./controllers/monthlyPayroll.controller");
const employeeSalaryAdjustmentRoutes = require("./routes/employeeSalaryAdjustment.routes");
const employeeMonthlyPayrollRoutes = require("./routes/employeeMonthlyPayroll.routes");
const unpaidLeaveAttendanceRoutes = require('./routes/unpaidLeaveAttendance.routes');
const employeePayrollLockRoutes = require("./routes/employeePayrollLock.routes");


require("./cron/attendance.cron");
require("./cron/absentAttendance.cron");
require("./cron/halfDayAttendanceCron");
require("./cron/missingPunchAttendance.cron");
require("./cron/lateEarlyAttendance.cron");

// ==========================================
// APP CONFIGURATION
// ==========================================

console.log("CLIENT_URL =", process.env.CLIENT_URL);

const app = express();
const PORT = process.env.PORT || 5500;

const server = http.createServer(app);

// ==========================================
// SOCKET.IO
// ==========================================

const io = new Server(server, {
  cors: {
    origin: process.env.CLIENT_URL,
    methods: ["GET", "POST"],
  },
});

const userSockets = new Map();

io.on("connection", (socket) => {
  const empId = socket.handshake.query.empId;

  if (empId) {
    userSockets.set(empId.toString(), socket.id);
    console.log(`Socket: User ${empId} connected on ${socket.id}`);
  }

  socket.on("disconnect", () => {
    if (empId) {
      userSockets.delete(empId.toString());
      console.log(`Socket: User ${empId} disconnected`);
    }
  });
});

// ==========================================
// GLOBAL MIDDLEWARE
// ==========================================

app.use((req, res, next) => {
  req.io = io;
  req.userSockets = userSockets;
  req.db = db;
  req.sequelize = sequelize;
  next();
});

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(auditContext)

app.use(
  cors({
    origin: process.env.CLIENT_URL,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  })
);

app.use(
  "/IHRDocument",
  express.static(path.join(__dirname, "IHRDocument"))
);

// ==========================================
// API ROUTES
// ==========================================

app.use("/api/auth", userRoutes);

app.use("/api/employee/attendance", employRoutes);
app.use("/api/employee/profile", profileRoutes);

app.use("/api/admin/attendance", attendanceRoutes);
app.get(
  "/api/attendance/organization/today",
  authMiddleware,
  isAdmin,
  attendanceController.getTodayOrganizationAttendance,
);
app.use("/api/admin/shifts", shiftRoutes);

app.use("/api", reportingRoutes);
app.use("/api/departments", departmentRoutes);
app.use("/api/designations", designationRoutes);
app.use("/api/employee-types", employeeTypeRoutes);
app.use("/api/contact-types", contactTypeRoutes);
app.use("/api/nationalities", nationalityRoutes);
app.use("/api/genders", genderRoutes);
app.use("/api/marital-statuses", maritalStatusRoutes);
app.use("/api/document-types", documentTypeRoutes);
app.use("/api/countries", countryRoutes);
app.use("/api/states", stateRoutes);
app.use("/api/cities", cityRoutes);
app.use("/api/blood-groups", bloodGroupRoutes);
app.use("/api/branches", branchRoutes);

app.use("/vendor-details", vendorDetailsRoutes);
app.use("/api/vendor-master", vendorTypeRoutes);

app.use("/api/degrees", degreeRoutes);
app.use("/api/bank-account-types", bankAccountTypeRoutes);

app.use("/api/leave-types", leaveTypeRoutes);
app.use(["/api/leave", "/api/leaves", "/api/attendance-regularization"], relinkAbsent);
app.use("/api/leave-status", leaveStatusRoutes);
app.use("/api/leave", leaveProcessRoutes);
app.use("/api/leaves/types", leavesRoutes);
app.use("/api/leave-quota", leaveQuotaRoutes);
app.use("/api/approval-workflows", approvalWorkflowRoutes);
app.use("/api/approvals", approvalRoutes);

app.use("/api/settings", settingsRoutes);
app.use("/api/dashboard", dashboardRoutes);

app.use("/api/holiday-types", holidayTypeRoutes);
app.use("/api/holidays", holidayRoutes);

app.use("/api", companyRoutes);

app.use("/api/cron-jobs", cronJobsRoutes);

app.use("/api/mobile-activity-logs", mobilePunchLogRoutes);
app.use("/api/punch-types", punchTypeRoutes);

app.use("/api/update-schedule", cronRoutes);

app.use("/api/salary-slips", salarySlipRoutes);
app.use("/api/employees", bulkEmployeeUploadRoutes);

app.use("/api/hr-support", hrSupportRoutes);
app.use("/api/hr-support-request-types", hrSupportRequestTypeRoutes);
app.use("/api/attendance-status", attendanceStatus);
app.use("/api/attendance-regularization", attendanceRegularizationRoutes);
app.use("/api/employee", employeeDetailsRoutes);

app.use("/api/shifts", empshiftRoutes);
app.use("/api/shift-roster", shiftRosterRoutes);

app.use("/api/attendance", missingPunchRoutes);
app.use("/api/absent-attendance", absentAttendanceRoutes);
app.use("/api/half-day-attendance", halfDayAttendanceRoutes);
app.use("/api/missing-punch-attendance", missingPunchAttendanceRoutes);
app.use("/api/late-early-attendance", lateEarlyAttendanceRoutes);
app.use("/api/employees", empTaxDetailsRoutes);
/* ---------- Payroll ---------- */
app.use("/api/payroll/component-types", payrollComponentTypeRoutes);
app.use("/api/payroll/components", payrollComponentMasterRoutes); 
app.use("/api/payroll/statuses", payrollStatusRoutes);   
app.use("/api/payroll/salary-configurations", employeeSalaryConfigurationRoutes); 
app.use("/api/payroll/monthly-payroll", monthlyPayrollRoutes);
app.get("/api/payroll/employee-payroll-summary", monthlyPayrollController.employeePayrollSummary);
app.use("/api/payroll/salary-adjustments", employeeSalaryAdjustmentRoutes); 
app.use("/api/employee-monthly-payroll", employeeMonthlyPayrollRoutes);
app.use("/api/audit", require("./routes/audit.routes"));
app.use("/api/unpaid-leave-attendance",unpaidLeaveAttendanceRoutes);
app.use("/api/employee-payroll-lock", employeePayrollLockRoutes);
app.use("/api/hr-support-logs", require("./routes/hrSupportLog.routes"));
app.use("/api/master-logs", require("./routes/masterLog.routes"));

app.get("/health", async (req, res) => {
  try {
    await sequelize.authenticate();

    const shiftModels = {
      EmployeeShiftRoster: !!db.EmployeeShiftRoster,
      EmployeeShiftRosterWeek: !!db.EmployeeShiftRosterWeek,
      EmployeeShiftRosterDays: !!db.EmployeeShiftRosterDays,
      ShiftMaster: !!db.ShiftMaster,
      Personal: !!db.Personal,
    };

    res.json({
      status: "ok",
      db: "connected",
      models: Object.keys(db).filter(
        (key) => !["sequelize", "Sequelize"].includes(key)
      ),
      shiftRosterModels: shiftModels,
      uptime: process.uptime(),
    });
  } catch (err) {
    res.status(500).json({
      status: "error",
      message: err.message,
    });
  }
});

// ==========================================
// 404 HANDLER
// ==========================================

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route ${req.originalUrl} not found`,
  });
});

// ==========================================
// GLOBAL ERROR HANDLER
// ==========================================

app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);

  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal Server Error",
  });
});

// ==========================================
// START SERVER
// ==========================================

server.listen(PORT, async () => {
  try {
    await connectDB();
     await initAudit(); 
    console.log(`✅ Server Running on PORT ${PORT}`);
  } catch (err) {
    console.error("Database connection failed:", err);
  }
});
