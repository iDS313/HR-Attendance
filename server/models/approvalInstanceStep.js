module.exports = (sequelize, DataTypes) => {
  const IST_NOW = sequelize.literal("(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')");

  return sequelize.define(
    "ApprovalInstanceStep",
    {
      id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
      instance_id: { type: DataTypes.BIGINT, allowNull: false },
      workflow_step_id: { type: DataTypes.BIGINT, allowNull: false },
      step_order: { type: DataTypes.INTEGER, allowNull: false },
      // actual approver (organizations.pr_id); NULL only for a skipped optional step
      approver_pr_id: { type: DataTypes.BIGINT, allowNull: true },
      approval_mode: { type: DataTypes.STRING(10), allowNull: false },
      is_mandatory: { type: DataTypes.BOOLEAN, allowNull: false },
      status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: "WAITING" },
      remarks: { type: DataTypes.TEXT, allowNull: true },
      assigned_at: { type: DataTypes.DATE, allowNull: true },
      acted_at: { type: DataTypes.DATE, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
    },
    { tableName: "approval_instance_steps", timestamps: false }
  );
};