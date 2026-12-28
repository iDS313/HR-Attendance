module.exports = (sequelize, DataTypes) => {
  const IST_NOW = sequelize.literal("(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')");

  return sequelize.define(
    "ApprovalInstance",
    {
      id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
      workflow_id: { type: DataTypes.BIGINT, allowNull: false },
      request_type_id: { type: DataTypes.BIGINT, allowNull: false },
      // polymorphic: leave request id or regularization request id (no foreign key on purpose)
      request_id: { type: DataTypes.BIGINT, allowNull: false },
      employee_pr_id: { type: DataTypes.BIGINT, allowNull: false },
      attempt_no: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
      current_step_order: { type: DataTypes.INTEGER, allowNull: true },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "PENDING" },
      is_current: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      submitted_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
      completed_at: { type: DataTypes.DATE, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
    },
    { tableName: "approval_instances", timestamps: false }
  );
};