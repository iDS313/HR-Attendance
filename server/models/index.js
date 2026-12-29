require("./pgTypeParsers");

const { DataTypes } = require("sequelize");
const { sequelize, connectDB } = require("../db/SequelizeDB");
const personal = require("./personal");

const db = {};

db.sequelize = sequelize;
db.Sequelize = require("sequelize").Sequelize;

/* ---------- Load Models ---------- */

db.CompaniesMaster = require("./companiesMaster")(sequelize, DataTypes);
db.EmployeeTypeMaster = require("./employeeTypeMaster")(sequelize, DataTypes);
db.LeaveQuota = require("./leaveQuota")(sequelize, DataTypes);
db.LeaveRequests = require("./leaveRequests")(sequelize, DataTypes);
db.LeaveStatus = require("./leaveStatus")(sequelize, DataTypes);
db.LeaveTypes = require("./leaveTypes")(sequelize, DataTypes);
db.Organizations = require("./organizations")(sequelize, DataTypes);
db.Personal = require("./personal")(sequelize, DataTypes);
db.UserRoleRelation = require("./userRoleRelation")(sequelize, DataTypes);
db.UsrRoleMaster = require("./usrRoleMaster")(sequelize, DataTypes);
db.Login = require("./login")(sequelize, DataTypes);
db.UserImage = require("./userImage")(sequelize, DataTypes);
db.Address = require("./address")(sequelize, DataTypes);
db.BankAccount = require("./bankAccount")(sequelize, DataTypes);
db.EmpTaxDetails = require("./EmpTaxDetails")(sequelize, DataTypes);
db.Contact = require("./contact")(sequelize, DataTypes);
db.DepartmentMaster = require("./departmentMaster")(sequelize, DataTypes);
db.DesignationMaster = require("./designationMaster")(sequelize, DataTypes);
db.Document = require("./document")(sequelize, DataTypes);
db.Education = require("./education")(sequelize, DataTypes);
db.Experience = require("./experience")(sequelize, DataTypes);
db.Nominee = require("./nominee")(sequelize, DataTypes);
db.VendorMaster = require("./vendorMaster")(sequelize, DataTypes);
db.ActivityLogMobile = require("./activityLogMobile")(sequelize,DataTypes);
db.ApprovalRequestType = require("./approvalRequestType")(sequelize, DataTypes);
db.ApprovalApproverType = require("./approvalApproverType")(sequelize, DataTypes);
db.ApprovalWorkflow = require("./approvalWorkflow")(sequelize, DataTypes);
db.ApprovalWorkflowStep = require("./approvalWorkflowStep")(sequelize, DataTypes);
db.ApprovalInstance = require("./approvalInstance")(sequelize, DataTypes);
db.ApprovalInstanceStep = require("./approvalInstanceStep")(sequelize, DataTypes);

/* ---------- Attendance & Holiday Models ---------- */
db.ActivityLog       = require("./activityLog")(sequelize, DataTypes);
db.AttendanceLog     = require("./attendanceLog")(sequelize, DataTypes);
db.AttendanceStatus  = require("./attendenceStatus")(sequelize, DataTypes);
db.DailyAttendance   = require("./dailyAttendance")(sequelize, DataTypes);
db.Holiday           = require("./holiday")(sequelize, DataTypes);
db.WeeklyAttendance  = require("./weeklyAttendance")(sequelize, DataTypes);
db.MonthlyAttendance = require("./monthlyAttendance")(sequelize, DataTypes);
db.HolidayTypeMaster = require("./holidayTypeMaster")(sequelize, DataTypes);
db.EmployeeEmail = require("./employeeEmail")(sequelize, DataTypes);

db.SalarySlips = require("./salarySlips")(sequelize, DataTypes);
db.SalarySlipFiles = require("./salarySlipFiles")(sequelize, DataTypes);
db.BranchMaster = require("./BranchMaster")(sequelize, DataTypes);
/* ---------- Attendance Regularization Models ---------- */

db.UnpaidLeaveAttendance = require('./unpaidLeaveAttendance')(
    sequelize,
    DataTypes
);

db.RegularizationType = require("./RegularizationType")(
  sequelize,
  DataTypes
);

db.ApprovalStatus = require("./ApprovalStatus")(
  sequelize,
  DataTypes
);

db.ActivityLogPunchType = require("./ActivityLogPunchType")(
  sequelize,
  DataTypes
);

db.AttendanceRegularization = require("./AttendanceRegularization")(
  sequelize,
  DataTypes
);

db.AttendanceRegularizationItem = require("./AttendanceRegularizationItem")(
  sequelize,
  DataTypes
);

db.AttendanceRegularizationLog = require("./AttendanceRegularizationLog")(
  sequelize,
  DataTypes
);

db.AttendanceRegularizationBackup =
  require("./AttendanceRegularizationBackup")(
    sequelize,
    DataTypes
  );

db.ShiftMaster = require("./shift_master")(sequelize, DataTypes);
db.ShiftMasterDays = require("./shift_master_days")(sequelize, DataTypes);
db.ShiftMasterBreaks = require("./shift_master_breaks")(sequelize, DataTypes);
db.EmployeeShiftRoster = require("./employee_shift_roster")( sequelize,  DataTypes);
db.AbsentAttendance = require("./AbsentAttendance")(sequelize, DataTypes);
db.ActionStatus = require("./AbsentActionStatus")(sequelize, DataTypes);
db.HalfDayAttendance = require("./HalfDayAttendance")(sequelize, DataTypes);
db.MissingPunchAttendance = require("./MissingPunchAttendance")(sequelize, DataTypes);
db.LateEarlyAttendance = require("./LateEarlyAttendance")(sequelize, DataTypes);
db.EmployeeShiftRosterWeek = require("./employeeShiftRosterWeek")(
  sequelize,
  DataTypes
);
db.EmployeeShiftRosterDays = require("./employeeShiftRosterDays")(
  sequelize,
  DataTypes
);
/* ---------- Associations ---------- */

// Personal <-> Organizations

db.Personal.hasMany(db.Organizations, {
  foreignKey: "pr_id",
  as: "organizations",
});

db.Organizations.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

// Personal <-> LeaveRequests

db.Personal.hasMany(db.LeaveRequests, {
  foreignKey: "lr_pr_id",
  as: "leaveRequests",
});

db.LeaveRequests.belongsTo(db.Personal, {
  foreignKey: "lr_pr_id",
  as: "personal",
});

// Personal <-> LeaveQuota

db.Personal.hasMany(db.LeaveQuota, {
  foreignKey: "lq_pr_id",
  as: "leaveQuotas",
});

db.LeaveQuota.belongsTo(db.Personal, {
  foreignKey: "lq_pr_id",
  as: "personal",
});

// Personal <-> UserRoleRelation

db.Personal.hasMany(db.UserRoleRelation, {
  foreignKey: "pr_id",
  as: "userRoles",
});

db.UserRoleRelation.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

// Role Master <-> UserRoleRelation

db.UsrRoleMaster.hasMany(db.UserRoleRelation, {
  foreignKey: "rl_role_id",
  as: "userRoles",
});

db.UserRoleRelation.belongsTo(db.UsrRoleMaster, {
  foreignKey: "rl_role_id",
  as: "role",
});

// LeaveRequests <-> LeaveTypes

db.LeaveTypes.hasMany(db.LeaveRequests, {
  foreignKey: "lr_leave_type_id",
  as: "requests",
});

db.LeaveRequests.belongsTo(db.LeaveTypes, {
  foreignKey: "lr_leave_type_id",
  as: "leaveType",
});

// LeaveRequests <-> LeaveStatus

db.LeaveStatus.hasMany(db.LeaveRequests, {
  foreignKey: "lr_status_id",
  as: "requests",
});

db.LeaveRequests.belongsTo(db.LeaveStatus, {
  foreignKey: "lr_status_id",
  as: "status",
});

// LeaveQuota <-> LeaveTypes

db.LeaveTypes.hasMany(db.LeaveQuota, {
  foreignKey: "lq_leave_type_id",
  as: "quotas",
});

db.LeaveQuota.belongsTo(db.LeaveTypes, {
  foreignKey: "lq_leave_type_id",
  as: "leaveType",
});

// LeaveQuota <-> EmployeeTypeMaster

db.EmployeeTypeMaster.hasMany(db.LeaveQuota, {
  foreignKey: "lq_emptype",
  as: "quotas",
});

db.LeaveQuota.belongsTo(db.EmployeeTypeMaster, {
  foreignKey: "lq_emptype",
  as: "employeeType",
});

// LeaveTypes <-> EmployeeTypeMaster

db.EmployeeTypeMaster.hasMany(db.LeaveTypes, {
  foreignKey: "lt_emptype",
  as: "leaveTypes",
});

db.LeaveTypes.belongsTo(db.EmployeeTypeMaster, {
  foreignKey: "lt_emptype",
  as: "employeeType",
});

// Organizations <-> CompaniesMaster

db.CompaniesMaster.hasMany(db.Organizations, {
  foreignKey: "or_company_id",
  as: "employees",
});

db.Organizations.belongsTo(db.CompaniesMaster, {
  foreignKey: "or_company_id",
  as: "company",
});

// Organizations <-> EmployeeTypeMaster

db.EmployeeTypeMaster.hasMany(db.Organizations, {
  foreignKey: "or_employee_type_id",
  as: "employees",
});

db.Organizations.belongsTo(db.EmployeeTypeMaster, {
  foreignKey: "or_employee_type_id",
  as: "employeeType",
});

// Organizations self-reference

db.Organizations.belongsTo(db.Organizations, {
  foreignKey: "or_reporting_to_id",
  as: "reportingTo",
});

db.Organizations.hasMany(db.Organizations, {
  foreignKey: "or_reporting_to_id",
  as: "reportees",
});

// LeaveRequests <-> Approver

db.Personal.hasMany(db.LeaveRequests, {
  foreignKey: "lr_approver_by",
  as: "approvedRequests",
});

db.LeaveRequests.belongsTo(db.Personal, {
  foreignKey: "lr_approver_by",
  as: "approver",
});

// LeaveRequests <-> ReportingTo

db.Personal.hasMany(db.LeaveRequests, {
  foreignKey: "lr_reporting_to",
  as: "reportedRequests",
});

db.LeaveRequests.belongsTo(db.Personal, {
  foreignKey: "lr_reporting_to",
  as: "reportingTo",
});

/* ---------- Login <-> Personal ---------- */

db.Personal.hasOne(db.Login, {
  foreignKey: "pr_id",
  as: "login",
});

db.Login.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

/* ---------- UserImage <-> Personal ---------- */

db.Personal.hasMany(db.UserImage, {
  foreignKey: "pr_id",
  as: "userImages",
});

db.UserImage.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

/* ---------- Personal -> Profile Tables ---------- */

db.Personal.hasMany(db.Address, {
  foreignKey: "pr_id",
  as: "addresses",
});

db.Address.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

db.Personal.hasMany(db.BankAccount, {
  foreignKey: "pr_id",
  as: "bankAccounts",
});

db.BankAccount.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

db.Personal.hasMany(db.Contact, {
  foreignKey: "pr_id",
  as: "contacts",
});

db.Contact.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

db.Personal.hasMany(db.Document, {
  foreignKey: "pr_id",
  as: "documents",
});

db.Document.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

db.Personal.hasMany(db.Education, {
  foreignKey: "pr_id",
  as: "educations",
});

db.Education.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

db.Personal.hasMany(db.Experience, {
  foreignKey: "pr_id",
  as: "experiences",
});

db.Experience.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});

db.Personal.hasMany(db.Nominee, {
  foreignKey: "pr_id",
  as: "nominees",
});

db.Nominee.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  as: "personal",
});


/* ---------- new  Payroll models ---------- */
db.PayrollComponentType = require("./payrollComponentType.model")(sequelize, DataTypes);
db.PayrollComponentMaster = require("./payrollComponentMaster")(sequelize, DataTypes);
db.PayrollStatus = require("./payrollStatus")(sequelize, DataTypes);
db.EmployeeSalaryConfiguration = require("./employeeSalaryConfiguration")(sequelize, DataTypes);
db.EmployeeSalaryComponent = require("./employeeSalaryComponent")(sequelize, DataTypes);
db.MonthlyPayroll = require("./monthlyPayroll")(sequelize, DataTypes);
db.MonthlyPayrollDetail = require("./monthlyPayrollDetail")(sequelize, DataTypes);
db.EmployeeSalaryAdjustment = require("./employeeSalaryAdjustment")(sequelize, DataTypes);
db.PayrollDraft = require("./payroll_draft")(sequelize, DataTypes);

/* ---------- Organizations -> Master Data ---------- */

db.Organizations.belongsTo(db.VendorMaster, {
  foreignKey: "or_vendor_id",
  as: "vendor",
});

db.Organizations.belongsTo(db.DepartmentMaster, {
  foreignKey: "or_department_id",
  as: "department",
});

db.Organizations.belongsTo(db.DesignationMaster, {
  foreignKey: "or_designation_id",
  as: "designation",
});

db.DepartmentMaster.hasMany(db.Organizations, {
  foreignKey: "or_department_id",
  sourceKey: "DepartmentId",
  as: "employees",
});

// Attendance
db.DailyAttendance.belongsTo(db.AttendanceStatus, {  foreignKey: "status_id", as: "status",});
db.DailyAttendance.belongsTo(db.AttendanceRegularization, {
  foreignKey: "regularization_id",
  targetKey: "ar_id",
  as: "regularization",
  constraints: false,
});

db.AttendanceRegularization.hasMany(db.DailyAttendance, {
  foreignKey: "regularization_id",
  sourceKey: "ar_id",
  as: "dailyAttendance",
  constraints: false,
});

db.WeeklyAttendance.belongsTo(db.AttendanceRegularization, {
  foreignKey: "regularization_id",
  targetKey: "ar_id",
  as: "regularization",
  constraints: false,
});

db.AttendanceRegularization.hasMany(db.WeeklyAttendance, {
  foreignKey: "regularization_id",
  sourceKey: "ar_id",
  as: "weeklyAttendance",
  constraints: false,
});

db.MonthlyAttendance.belongsTo(db.AttendanceRegularization, {
  foreignKey: "regularization_id",
  targetKey: "ar_id",
  as: "regularization",
  constraints: false,
});

db.AttendanceLog.belongsTo(db.AttendanceRegularization, {
  foreignKey: "regularization_id",
  targetKey: "ar_id",
  as: "regularization",
  constraints: false,
});

db.AttendanceRegularization.hasMany(db.AttendanceLog, {
  foreignKey: "regularization_id",
  sourceKey: "ar_id",
  as: "attendanceLogs",
  constraints: false,
});

db.AttendanceRegularization.hasMany(db.MonthlyAttendance, {
  foreignKey: "regularization_id",
  sourceKey: "ar_id",
  as: "monthlyAttendance",
  constraints: false,
});

/* ---------- Personal <-> Employee Tax Details ---------- */

db.Personal.hasOne(db.EmpTaxDetails, {
  foreignKey: "pr_id",
  sourceKey: "pr_id",
  as: "taxDetails",
});

db.EmpTaxDetails.belongsTo(db.Personal, {
  foreignKey: "pr_id",
  targetKey: "pr_id",
  as: "personal",
});

db.AttendanceStatus.hasMany(db.DailyAttendance, {foreignKey: "status_id", as: "attendanceRecords",});
// Holidays
db.Holiday.belongsTo(db.HolidayTypeMaster, { foreignKey: "holiday_id", targetKey: "holiday_type_id", as: "holidayType",});
// Employee ↔ Attendance
db.Organizations.hasMany(db.DailyAttendance, { foreignKey: "emp_id", sourceKey: "or_emp_id", as: "attendance",});

db.SalarySlips.belongsTo(db.Personal, {
  foreignKey: "employee_id",
  targetKey: "pr_id",
  as: "employee",
});

db.Personal.hasMany(db.SalarySlips, {
  foreignKey: "employee_id",
  sourceKey: "pr_id",
  as: "salarySlips",
});

db.SalarySlips.hasMany(db.SalarySlipFiles, {
  foreignKey: "salary_slip_id",
  sourceKey: "salary_slip_id",
  as: "files",
});

db.SalarySlipFiles.belongsTo(db.SalarySlips, {
  foreignKey: "salary_slip_id",
  targetKey: "salary_slip_id",
  as: "salarySlip",
});

/* ---------- HR Support Models ---------- */

db.HrSupportRequest = require("./hrSupportRequest")(
  sequelize,
  DataTypes
);

db.HrSupportRequestType = require("./hrSupportRequestType")(
  sequelize,
  DataTypes
);

db.HrSupportStatus = require("./hrSupportStatus")(
  sequelize,
  DataTypes
);

db.HrSupportMessage = require("./hrSupportMessage")(
  sequelize,
  DataTypes
);

db.HrSupportMessageRead = require("./hrSupportMessageRead")(
  sequelize,
  DataTypes
);

db.HrSupportAttachment = require("./hrSupportAttachment")(
  sequelize,
  DataTypes
);

db.HrSupportActivity = require("./hrSupportActivity")(
  sequelize,
  DataTypes
);

/* ---------- HR Support Associations ---------- */

// Request -> Employee

db.HrSupportRequest.belongsTo(db.Personal, {
  foreignKey: "hsr_pr_id",
  as: "employee",
});

// Request -> Request Type

db.HrSupportRequest.belongsTo(db.HrSupportRequestType, {
  foreignKey: "hsr_request_type_id",
  as: "requestType",
});

// Request -> Status

db.HrSupportRequest.belongsTo(db.HrSupportStatus, {
  foreignKey: "hsr_status_id",
  as: "status",
});

// Request -> Assigned HR/User

db.HrSupportRequest.belongsTo(db.Personal, {
  foreignKey: "hsr_assigned_to",
  as: "assignedTo",
});

// Request -> Created By

db.HrSupportRequest.belongsTo(db.Personal, {
  foreignKey: "hsr_created_by",
  as: "createdBy",
});

// Request -> Updated By

db.HrSupportRequest.belongsTo(db.Personal, {
  foreignKey: "hsr_updated_by",
  as: "updatedBy",
});

// Request -> Closed By

db.HrSupportRequest.belongsTo(db.Personal, {
  foreignKey: "hsr_closed_by",
  as: "closedBy",
});

// Request Type -> Created By

db.HrSupportRequestType.belongsTo(db.Personal, {
  foreignKey: "rst_created_by",
  as: "createdBy",
});

// Request Type -> Updated By

db.HrSupportRequestType.belongsTo(db.Personal, {
  foreignKey: "rst_updated_by",
  as: "updatedBy",
});

// Status -> Created By

db.HrSupportStatus.belongsTo(db.Personal, {
  foreignKey: "hss_created_by",
  as: "createdBy",
});

// Status -> Updated By

db.HrSupportStatus.belongsTo(db.Personal, {
  foreignKey: "hss_updated_by",
  as: "updatedBy",
});

// Message -> Request

db.HrSupportMessage.belongsTo(db.HrSupportRequest, {
  foreignKey: "hsm_request_id",
  as: "request",
});

// Message -> Sender

db.HrSupportMessage.belongsTo(db.Personal, {
  foreignKey: "hsm_sender_pr_id",
  as: "sender",
});

// Message Read -> Message

db.HrSupportMessageRead.belongsTo(db.HrSupportMessage, {
  foreignKey: "hsmr_message_id",
  as: "message",
});

// Message Read -> User

db.HrSupportMessageRead.belongsTo(db.Personal, {
  foreignKey: "hsmr_user_id",
  as: "user",
});

// Attachment -> Request

db.HrSupportAttachment.belongsTo(db.HrSupportRequest, {
  foreignKey: "hsa_request_id",
  as: "request",
});

// Attachment -> Message

db.HrSupportAttachment.belongsTo(db.HrSupportMessage, {
  foreignKey: "hsa_message_id",
  as: "message",
});

// Attachment -> Uploaded By

db.HrSupportAttachment.belongsTo(db.Personal, {
  foreignKey: "hsa_uploaded_by",
  as: "uploadedBy",
});

// Activity -> Request

db.HrSupportActivity.belongsTo(db.HrSupportRequest, {
  foreignKey: "hsa_request_id",
  as: "request",
});

// Activity -> Performed By

db.HrSupportActivity.belongsTo(db.Personal, {
  foreignKey: "hsa_performed_by",
  as: "performedBy",
});

// Message -> Read Records

db.HrSupportMessage.hasMany(db.HrSupportMessageRead, {
  foreignKey: "hsmr_message_id",
  as: "readRecords",
});

db.HrSupportMessage.hasMany(db.HrSupportAttachment, {
  foreignKey: "hsa_message_id",
  as: "attachments",
});

/* ============================================================
   ATTENDANCE REGULARIZATION ASSOCIATIONS
   ============================================================ */

// AttendanceRegularization <-> Personal

db.AttendanceRegularization.belongsTo(db.Personal, {
  foreignKey: "ar_pr_id",
  as: "employee",
});

db.AttendanceRegularization.belongsTo(db.Personal, {
  foreignKey: "ar_manager_id",
  as: "manager",
});

db.AttendanceRegularization.belongsTo(db.Personal, {
  foreignKey: "ar_hr_id",
  as: "hr",
});

db.Personal.hasMany(db.AttendanceRegularization, {
  foreignKey: "ar_pr_id",
  as: "regularizationRequests",
});

// AttendanceRegularization <-> Items

db.AttendanceRegularization.hasMany(db.AttendanceRegularizationItem, {
  foreignKey: "ar_id",
  as: "items",
  onDelete: "CASCADE",
});

db.AttendanceRegularizationItem.belongsTo(
  db.AttendanceRegularization,
  {
    foreignKey: "ar_id",
    as: "request",
  }
);

// AttendanceRegularization <-> Logs

db.AttendanceRegularization.hasMany(db.AttendanceRegularizationLog, {
  foreignKey: "ar_id",
  as: "logs",
  onDelete: "CASCADE",
});

db.AttendanceRegularizationLog.belongsTo(
  db.AttendanceRegularization,
  {
    foreignKey: "ar_id",
    as: "request",
  }
);

// Approval Status

db.AttendanceRegularization.belongsTo(db.ApprovalStatus, {
  foreignKey: "ar_status",
  targetKey: "as_code",
  as: "statusMaster",
  constraints: false,
});

// Regularization Type

db.AttendanceRegularizationItem.belongsTo(db.RegularizationType, {
  foreignKey: "ari_type_code",
  targetKey: "rt_code",
  as: "typeMaster",
  constraints: false,
});

// ActivityLog Punch Type

db.ActivityLog.belongsTo(db.ActivityLogPunchType, {
  foreignKey: "punch_type",
  targetKey: "alpt_code",
  as: "punchTypeMaster",
  constraints: false,
});


db.ActivityLog.belongsTo(db.AttendanceRegularization, {
  foreignKey: "regularization_id",
  targetKey: "ar_id",
  as: "regularization",
  constraints: false,
});

db.AttendanceRegularization.hasMany(db.ActivityLog, {
  foreignKey: "regularization_id",
  sourceKey: "ar_id",
  as: "activityLogs",
  constraints: false,
});

/* ============================================================
   ATTENDANCE REGULARIZATION BACKUP
   ============================================================ */

db.AttendanceRegularization.hasOne(
  db.AttendanceRegularizationBackup,
  {
    foreignKey: "ar_id",
    sourceKey: "ar_id",
    as: "backup",
    onDelete: "CASCADE",
    onUpdate: "CASCADE",
  }
);

db.AttendanceRegularizationBackup.belongsTo(
  db.AttendanceRegularization,
  {
    foreignKey: "ar_id",
    targetKey: "ar_id",
    as: "regularization",
  }
);

// Backup -> Created By

db.AttendanceRegularizationBackup.belongsTo(db.Personal, {
  foreignKey: "created_by",
  targetKey: "pr_id",
  as: "createdBy",
  constraints: false,
});

// Backup -> Restored By

db.Organizations.belongsTo(db.BranchMaster, {
  foreignKey: "or_reporting_location_id",
  targetKey: "branch_id",
  as: "reportingLocation",
});

db.BranchMaster.hasMany(db.Organizations, {
  foreignKey: "or_reporting_location_id",
  sourceKey: "branch_id",
  as: "employees",
});

db.AttendanceRegularizationBackup.belongsTo(db.Personal, {
  foreignKey: "restored_by",
  targetKey: "pr_id",
  as: "restoredBy",
  constraints: false,
});
db.ShiftMaster.hasMany(db.ShiftMasterDays, {
  foreignKey: "Smd_shift_id",
  sourceKey: "Sm_shift_id",
  as: "days",
});

db.ShiftMasterDays.belongsTo(db.ShiftMaster, {
  foreignKey: "Smd_shift_id",
  targetKey: "Sm_shift_id",
  as: "shift",
});

db.ShiftMaster.hasMany(db.ShiftMasterBreaks, {
  foreignKey: "Smb_shift_id",
  sourceKey: "Sm_shift_id",
  as: "breaks",
});

db.ShiftMasterBreaks.belongsTo(db.ShiftMaster, {
  foreignKey: "Smb_shift_id",
  targetKey: "Sm_shift_id",
  as: "shift",
});

db.ShiftMaster.hasMany(db.EmployeeShiftRoster, {
  foreignKey: "Esr_shift_id",
  sourceKey: "Sm_shift_id",
  as: "employeeRosters",
});

db.EmployeeShiftRoster.belongsTo(db.ShiftMaster, {
  foreignKey: "Esr_shift_id",
  targetKey: "Sm_shift_id",
  as: "shift",
});

db.Personal.hasMany(db.EmployeeShiftRoster, {
  foreignKey: "Esr_pr_id",
  sourceKey: "pr_id",
  as: "shiftRoster",
});

db.EmployeeShiftRoster.belongsTo(db.Personal, {
  foreignKey: "Esr_pr_id",
  targetKey: "pr_id",
  as: "employee",
});

db.ShiftMasterDays.belongsTo(db.AttendanceStatus, {
  foreignKey: "Smd_attendance_status_id",
  targetKey: "id",
  as: "attendanceStatus",
});

db.AttendanceStatus.hasMany(db.ShiftMasterDays, {
  foreignKey: "Smd_attendance_status_id",
  sourceKey: "id",
  as: "shiftDays",
});

db.HrSupportRequest.belongsTo(db.Organizations, {
  foreignKey: "hsr_pr_id",
  targetKey: "pr_id",
  as: "Organization",
});

/* ============================================================
   Mobile Activity logs adding the branch id 
   ============================================================ */

// ActivityLogMobile.branch_id -> BranchMaster.branch_id
db.ActivityLogMobile.belongsTo(db.BranchMaster, {
  foreignKey: "branch_id",
  targetKey: "branch_id",
  as: "branch",
  constraints: false,
});

db.BranchMaster.hasMany(db.ActivityLogMobile, {
  foreignKey: "branch_id",
  sourceKey: "branch_id",
  as: "activityLogs",
  constraints: false,
});

/* ============================================================
   ABSENT ATTENDANCE ASSOCIATIONS
   ============================================================ */

db.AbsentAttendance.belongsTo(db.Personal, {
  foreignKey: "absent_attendance_pr_id",
  targetKey: "pr_id",
  as: "employee",
  constraints: false,
});

db.AbsentAttendance.belongsTo(db.Organizations, {
  foreignKey: "absent_attendance_pr_id",
  targetKey: "pr_id",
  as: "organization",
  constraints: false,
});

db.AbsentAttendance.belongsTo(db.LeaveRequests, {
  foreignKey: "absent_attendance_leave_request_id",
  targetKey: "lr_leave_request_id",
  as: "leaveRequest",
  constraints: false,
});

db.AbsentAttendance.belongsTo(db.AttendanceRegularization, {
  foreignKey: "absent_attendance_regularization_id",
  targetKey: "ar_id",
  as: "regularization",
  constraints: false,
});
db.AbsentAttendance.belongsTo(db.ActionStatus, {
  foreignKey: "absent_attendance_action_status",
  targetKey: "action_status_record_id",
  as: "actionStatus",
  constraints: false,
});

/* ============================================================
   HALF DAY ATTENDANCE ASSOCIATIONS
   ============================================================ */
db.HalfDayAttendance.belongsTo(db.Personal, {
  foreignKey: "half_day_attendance_pr_id",
  targetKey: "pr_id",
  as: "employee",
  constraints: false,
});

db.HalfDayAttendance.belongsTo(db.Organizations, {
  foreignKey: "half_day_attendance_pr_id",
  targetKey: "pr_id",
  as: "organization",
  constraints: false,
});

db.HalfDayAttendance.belongsTo(db.LeaveRequests, {
  foreignKey: "half_day_attendance_leave_request_id",
  targetKey: "lr_leave_request_id",
  as: "leaveRequest",
  constraints: false,
});

db.HalfDayAttendance.belongsTo(db.AttendanceRegularization, {
  foreignKey: "half_day_attendance_regularization_id",
  targetKey: "ar_id",
  as: "regularization",
  constraints: false,
});

db.HalfDayAttendance.belongsTo(db.ActionStatus, {
  foreignKey: "half_day_attendance_action_status",
  targetKey: "action_status_record_id",
  as: "actionStatus",
  constraints: false,
});


/* ---------- MISSING PUNCH ATTENDANCE ASSOCIATIONS ---------- */
db.MissingPunchAttendance.belongsTo(db.Personal, {
  foreignKey: "missing_punch_attendance_pr_id", targetKey: "pr_id",
  as: "employee", constraints: false,
});
db.MissingPunchAttendance.belongsTo(db.Organizations, {
  foreignKey: "missing_punch_attendance_pr_id", targetKey: "pr_id",
  as: "organization", constraints: false,
});
db.MissingPunchAttendance.belongsTo(db.LeaveRequests, {
  foreignKey: "missing_punch_attendance_leave_request_id", targetKey: "lr_leave_request_id",
  as: "leaveRequest", constraints: false,
});
db.MissingPunchAttendance.belongsTo(db.AttendanceRegularization, {
  foreignKey: "missing_punch_attendance_regularization_id", targetKey: "ar_id",
  as: "regularization", constraints: false,
});

db.MissingPunchAttendance.belongsTo(db.ActionStatus, {
  foreignKey: "missing_punch_attendance_action_status",
  targetKey: "action_status_record_id",
  as: "actionStatus",
  constraints: false,
});
db.MissingPunchAttendance.belongsTo(db.DailyAttendance, {
  foreignKey: "missing_punch_attendance_daily_attendance_id",
  targetKey: "id",
  as: "dailyAttendance",
  constraints: false,
});

/* ---------- LATE / EARLY ATTENDANCE ASSOCIATIONS ---------- */
db.LateEarlyAttendance.belongsTo(db.Personal, {
  foreignKey: "late_early_attendance_pr_id", targetKey: "pr_id",
  as: "employee", constraints: false,
});
db.LateEarlyAttendance.belongsTo(db.Organizations, {
  foreignKey: "late_early_attendance_pr_id", targetKey: "pr_id",
  as: "organization", constraints: false,
});
db.LateEarlyAttendance.belongsTo(db.LeaveRequests, {
  foreignKey: "late_early_attendance_leave_request_id", targetKey: "lr_leave_request_id",
  as: "leaveRequest", constraints: false,
});
db.LateEarlyAttendance.belongsTo(db.AttendanceRegularization, {
  foreignKey: "late_early_attendance_regularization_id", targetKey: "ar_id",
  as: "regularization", constraints: false,
});
db.LateEarlyAttendance.belongsTo(db.ActionStatus, {
  foreignKey: "late_early_attendance_action_status", targetKey: "action_status_record_id",
  as: "actionStatus", constraints: false,
});



/* ---------- Payroll associations ---------- */
// Payroll Step 2: Component Master <-> Component Type
db.PayrollComponentMaster.belongsTo(db.PayrollComponentType, {
  foreignKey: "pcm_pct_id",
  targetKey: "pct_id",
  as: "componentType",
});

db.PayrollComponentType.hasMany(db.PayrollComponentMaster, {
  foreignKey: "pcm_pct_id",
  sourceKey: "pct_id",
  as: "components",
});

// Payroll Step 4: Salary Configuration <-> Personal
db.EmployeeSalaryConfiguration.belongsTo(db.Personal, {
  foreignKey: "esc_pr_id",
  targetKey: "pr_id",
  as: "employee",
});

db.Personal.hasMany(db.EmployeeSalaryConfiguration, {
  foreignKey: "esc_pr_id",
  sourceKey: "pr_id",
  as: "salaryConfigurations",
});

db.EmployeeSalaryComponent.belongsTo(
  db.PayrollComponentMaster,
  {
    foreignKey: "escd_pcm_id",
    targetKey: "pcm_id",
    as: "payrollComponent",
  }
);
db.EmployeeSalaryAdjustment.belongsTo(db.PayrollComponentType, {
  foreignKey: "esa_pct_id",
  targetKey: "pct_id",
  as: "componentType",
});

db.EmployeeSalaryAdjustment.belongsTo(db.MonthlyPayroll, {
  foreignKey: "esa_mp_id",
  targetKey: "mp_id",
  as: "payroll",
  constraints: false,
});

// Payroll Step 6: Salary Adjustment <-> Personal
db.EmployeeSalaryAdjustment.belongsTo(db.Personal, {
  foreignKey: "esa_pr_id",
  targetKey: "pr_id",
  as: "employee",
});

db.Personal.hasMany(db.EmployeeSalaryAdjustment, {
  foreignKey: "esa_pr_id",
  sourceKey: "pr_id",
  as: "salaryAdjustments",
});

db.MonthlyPayroll.belongsTo(db.Personal, {
  foreignKey: "mp_pr_id",
  targetKey: "pr_id",
  as: "employee",
});

db.Personal.hasMany(db.MonthlyPayroll, {
  foreignKey: "mp_pr_id",
  sourceKey: "pr_id",
  as: "monthlyPayrolls",
});

db.MonthlyPayroll.belongsTo(db.EmployeeSalaryConfiguration, {
  foreignKey: "mp_esc_id",
  targetKey: "esc_id",
  as: "salaryConfiguration",
  constraints: false,
});

db.MonthlyPayroll.belongsTo(db.PayrollStatus, {
  foreignKey: "mp_ps_status",
  targetKey: "ps_id",
  as: "status",
});

db.MonthlyPayroll.hasMany(db.MonthlyPayrollDetail, {
  foreignKey: "mpd_mp_id",
  sourceKey: "mp_id",
  as: "details",
});

db.MonthlyPayrollDetail.belongsTo(db.MonthlyPayroll, {
  foreignKey: "mpd_mp_id",
  targetKey: "mp_id",
  as: "payroll",
});

db.MonthlyPayrollDetail.belongsTo(db.EmployeeSalaryAdjustment, {
  foreignKey: "mpd_esa_id",
  targetKey: "esa_id",
  as: "adjustment",
  constraints: false,
});
// Unpaid Leave Attendance -> Action Status
db.UnpaidLeaveAttendance.belongsTo(db.ActionStatus, {
    foreignKey: 'unpaid_leave_attendance_action_status',
    targetKey: 'action_status_record_id',
    as: 'actionStatus'
});

// Unpaid Leave Attendance -> Employee
db.UnpaidLeaveAttendance.belongsTo(db.Personal, {
    foreignKey: 'unpaid_leave_attendance_pr_id',
    targetKey: 'pr_id',
    as: 'employee'
});

// Unpaid Leave Attendance -> Organization
db.UnpaidLeaveAttendance.belongsTo(db.Organizations, {
    foreignKey: 'unpaid_leave_attendance_pr_id',
    targetKey: 'pr_id',
    as: 'organization'
});

// Unpaid Leave Attendance -> Leave Request
db.UnpaidLeaveAttendance.belongsTo(db.LeaveRequests, {
    foreignKey: 'unpaid_leave_attendance_leave_request_id',
    targetKey: 'lr_leave_request_id',
    as: 'leaveRequest'
});

db.ApprovalRequestType.hasMany(db.ApprovalWorkflow, { foreignKey: "request_type_id", as: "workflows" });
db.ApprovalWorkflow.belongsTo(db.ApprovalRequestType, { foreignKey: "request_type_id", as: "requestType" });

db.ApprovalApproverType.hasMany(db.ApprovalWorkflowStep, { foreignKey: "approver_type_id", as: "steps" });
db.ApprovalWorkflowStep.belongsTo(db.ApprovalApproverType, { foreignKey: "approver_type_id", as: "approverType" });

db.ApprovalWorkflow.hasMany(db.ApprovalWorkflowStep, { foreignKey: "workflow_id", as: "steps" });
db.ApprovalWorkflowStep.belongsTo(db.ApprovalWorkflow, { foreignKey: "workflow_id", as: "workflow" });

db.ApprovalWorkflow.hasMany(db.ApprovalInstance, { foreignKey: "workflow_id", as: "instances" });
db.ApprovalInstance.belongsTo(db.ApprovalWorkflow, { foreignKey: "workflow_id", as: "workflow" });

db.ApprovalRequestType.hasMany(db.ApprovalInstance, { foreignKey: "request_type_id", as: "instances" });
db.ApprovalInstance.belongsTo(db.ApprovalRequestType, { foreignKey: "request_type_id", as: "requestType" });

db.ApprovalInstance.hasMany(db.ApprovalInstanceStep, { foreignKey: "instance_id", as: "steps" });
db.ApprovalInstanceStep.belongsTo(db.ApprovalInstance, { foreignKey: "instance_id", as: "instance" });

db.ApprovalWorkflowStep.hasMany(db.ApprovalInstanceStep, { foreignKey: "workflow_step_id", as: "instanceSteps" });
db.ApprovalInstanceStep.belongsTo(db.ApprovalWorkflowStep, { foreignKey: "workflow_step_id", as: "workflowStep" });

// who raised the request / who has to approve (no DB constraint, display only)
db.ApprovalInstance.belongsTo(db.Personal, {
  foreignKey: "employee_pr_id",
  targetKey: "pr_id",
  as: "employee",
  constraints: false,
});
db.ApprovalInstanceStep.belongsTo(db.Personal, {
  foreignKey: "approver_pr_id",
  targetKey: "pr_id",
  as: "approver",
  constraints: false,
});


module.exports = db;
