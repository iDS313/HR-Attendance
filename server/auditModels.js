const { DataTypes } = require("sequelize");
const { sequelize } = require("./db/SequelizeDB");

const AUDITED = [
  "Personal", "Organizations", "Login", "UserRoleRelation",
  "Education", "Experience", "Contact", "Nominee",
  "BankAccount", "Document", "Address", "UserImage",
];

// Masters: log name -> [table, primary key]
const MASTERS = {
  BankAccountType: ["bank_account_types", "id"],
  BloodGroup: ["blood_group_master", "blood_group_id"],
  BranchMaster: ["branch_master", "branch_id"],
  City: ["city_master", "city_id"],
  CompaniesMaster: ["companies_master", "cpt_id"],
  ContactType: ["contact_type_master", "contact_type_id"],
  Country: ["country_master", "country_id"],
  DepartmentMaster: ["department_master", "DepartmentId"],
  DesignationMaster: ["designation_master", "designation_id"],
  DocumentType: ["document_type_master", "document_type_id"],
  EmployeeType: ["employee_type_master", "employee_type_id"],
  Gender: ["gender_master", "gender_id"],
  Holiday: ["holidays", "holiday_id"],
  HolidayType: ["holiday_type_master", "holiday_type_id"],
  HrSupportRequestType: ["hr_support_request_type", "rst_id"],
  LeaveTypes: ["leave_types", "lt_leave_type_id"],
  MaritalStatus: ["marital_status_master", "marital_status_id"],
  Nationality: ["nationality_master", "nationality_id"],
  State: ["state_master", "state_id"],
  VendorMaster: ["vendor_master", "id"],
  VendorDetails: ["vendor_details", "vendor_id"],
  UserImage: ["user_image", "ui_id"],
};

// Friendly names for the "profile" column; others use the log name
const LABELS = {
  Organizations: "Organization",
  UserRoleRelation: "UserRole",
  BankAccount: "Bank",
  UserImage: "ProfileImage",
  Login: "Password",
};
const profileOf = (name) => LABELS[name] || name;

const AuditLog = sequelize.define("AuditLog", {
  log_no: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
  log_serial_id: DataTypes.STRING(30), // filled by the database trigger
  status: { type: DataTypes.STRING(20), allowNull: false },
  profile: { type: DataTypes.STRING(50), allowNull: false },
  change_of_emp: DataTypes.INTEGER,
  change_by_emp: DataTypes.INTEGER,
  changes_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: "audit_logs", timestamps: false });

module.exports = { AuditLog, AUDITED, MASTERS, profileOf };