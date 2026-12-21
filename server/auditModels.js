const { DataTypes } = require("sequelize");
const { sequelize } = require("./db/SequelizeDB");
const db = require("./models");

const AUDITED = [
  "Personal", "Organizations", "Login", "UserRoleRelation",
  "Education", "Experience", "Contact", "Nominee",
  "BankAccount", "Document", "Address", "UserImage",
];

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

const logModels = {}; // logModels.Personal, logModels.BankAccount...
for (const name of AUDITED) {
  if (db[name]) logModels[name] = defineLog(db[name].getTableName());
}

module.exports = logModels;