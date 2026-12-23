const { DataTypes } = require("sequelize");
const { sequelize } = require("./db/SequelizeDB");
const db = require("./models");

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

const defineLog = (table) => sequelize.define(`Log_${table}`, {
  id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
  record_id: DataTypes.STRING,
  pr_id: DataTypes.INTEGER,      // employee
  action: DataTypes.STRING,
  old_data: DataTypes.JSONB,
  new_data: DataTypes.JSONB,
  changed_by: DataTypes.INTEGER,
  changed_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
  api: DataTypes.TEXT,
}, { tableName: `Log_${table}`, timestamps: false });

const logModels = {}; // logModels.Personal, logModels.BranchMaster...
for (const name of AUDITED) {
  if (db[name]) logModels[name] = defineLog(db[name].getTableName());
}
for (const [name, [table]] of Object.entries(MASTERS)) {
  logModels[name] = defineLog(table);
}

module.exports = { logModels, MASTERS };