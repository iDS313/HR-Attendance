module.exports = (sequelize, DataTypes) => {
  const IST_NOW = sequelize.literal("(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')");

  return sequelize.define(
    "ApprovalWorkflowStep",
    {
      id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
      workflow_id: { type: DataTypes.BIGINT, allowNull: false },
      step_name: { type: DataTypes.STRING(150), allowNull: false },
      step_order: { type: DataTypes.INTEGER, allowNull: false },
      approver_type_id: { type: DataTypes.BIGINT, allowNull: false },
      hierarchy_level: { type: DataTypes.INTEGER, allowNull: true },
      designation_id: { type: DataTypes.BIGINT, allowNull: true },
      role_id: { type: DataTypes.BIGINT, allowNull: true },
      specific_employee_pr_id: { type: DataTypes.BIGINT, allowNull: true },
      approval_mode: { type: DataTypes.STRING(10), allowNull: false, defaultValue: "ANY_ONE" },
      is_mandatory: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
      created_by: { type: DataTypes.BIGINT, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
      updated_by: { type: DataTypes.BIGINT, allowNull: true },
    },
    { tableName: "approval_workflow_steps", timestamps: false }
  );
};