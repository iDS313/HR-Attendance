// Put this next to audit.js
const { DataTypes } = require("sequelize");
const { sequelize } = require("./db/SequelizeDB");

const HrSupportLog = sequelize.define("HrSupportLog", {
  log_no: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
  log_serial_id: DataTypes.STRING(30), // filled by the database trigger
  module: { type: DataTypes.STRING(20), allowNull: false },
  record_id: { type: DataTypes.STRING(50), allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false },
  created_by: DataTypes.INTEGER,
  created_at: DataTypes.DATE,
  updated_by: DataTypes.INTEGER,
  updated_at: DataTypes.DATE,
  responded_by: DataTypes.INTEGER,
  responded_at: DataTypes.DATE,
  changes_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: "hr_support_logs", timestamps: false });

// Each row is a snapshot: created / last updated / last responded as of this change
const write = async ({ module, recordId, status, actorId, createdBy, createdAt, transaction }) => {
  const record_id = String(recordId);
  const now = new Date();

  const last = await HrSupportLog.findOne({
    where: { module, record_id },
    order: [["log_no", "DESC"]],
    transaction,
  });

  const row = {
    module,
    record_id,
    status,
    created_by: createdBy ?? last?.created_by ?? null,
    created_at: createdAt ?? last?.created_at ?? null,
    updated_by: last?.updated_by ?? null,
    updated_at: last?.updated_at ?? null,
    responded_by: last?.responded_by ?? null,
    responded_at: last?.responded_at ?? null,
  };

  if (status === "Responded") {
    row.responded_by = actorId ?? null;
    row.responded_at = now;
  } else if (status !== "Created") {
    row.updated_by = actorId ?? null;
    row.updated_at = now;
  }

  return HrSupportLog.create(row, { transaction });
};

// request = HrSupportRequest instance
const logRequest = (request, status, actorId, transaction) =>
  write({
    module: "Request",
    recordId: request.hsr_request_no,
    status,
    actorId,
    createdBy: request.hsr_created_by,
    createdAt: request.hsr_created_at,
    transaction,
  });

// row = plain hr_support_request_type row
const logRequestType = (row, status, actorId, transaction) =>
  write({
    module: "RequestType",
    recordId: row.rst_id,
    status,
    actorId,
    createdBy: row.rst_created_by ?? (status === "Created" ? actorId : null),
    createdAt: row.rst_created_at ?? (status === "Created" ? new Date() : null),
    transaction,
  });

module.exports = { HrSupportLog, logRequest, logRequestType };