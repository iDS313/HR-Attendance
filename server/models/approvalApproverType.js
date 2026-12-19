module.exports = (sequelize, DataTypes) => {
  const IST_NOW = sequelize.literal("(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')");

  return sequelize.define(
    "ApprovalApproverType",
    {
      id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
      code: { type: DataTypes.STRING(50), allowNull: false },
      name: { type: DataTypes.STRING(100), allowNull: false },
      description: { type: DataTypes.TEXT, allowNull: true },
      is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
      created_by: { type: DataTypes.BIGINT, allowNull: true },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
      updated_by: { type: DataTypes.BIGINT, allowNull: true },
    },
    { tableName: "approval_approver_types", timestamps: false }
  );
};