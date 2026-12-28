const { DataTypes } = require("sequelize");
const { sequelize } = require("./db/SequelizeDB");

const MasterLog = sequelize.define("MasterLog", {
  log_no: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
  log_serial_id: DataTypes.STRING(30), // filled by the database trigger
  module: { type: DataTypes.STRING(50), allowNull: false },
  record_id: { type: DataTypes.STRING(50), allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false },
  created_by: DataTypes.INTEGER,
  created_at: DataTypes.DATE,
  updated_by: DataTypes.INTEGER,
  updated_at: DataTypes.DATE,
  changes_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: "master_logs", timestamps: false });

// one action = one row, holding only that action's user and time
const logMaster = (module, recordId, status, actorId, transaction) => {
  const by = status === "Created" ? "created_by" : "updated_by";
  const at = status === "Created" ? "created_at" : "updated_at";

  return MasterLog.create({
    module,
    record_id: String(recordId),
    status,
    [by]: actorId,
    [at]: new Date(),
  }, { transaction });
};

module.exports = { MasterLog, logMaster };