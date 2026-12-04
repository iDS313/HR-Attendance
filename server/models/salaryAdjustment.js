module.exports = (sequelize, DataTypes) => {
  const SalaryAdjustment = sequelize.define(
    "salary_adjustment",
    {
      sa_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      sa_request_id: { type: DataTypes.STRING(30), allowNull: true, unique: true },
      sa_pr_id: { type: DataTypes.INTEGER, allowNull: false },
      sa_year: { type: DataTypes.INTEGER, allowNull: false },
      sa_month: { type: DataTypes.INTEGER, allowNull: false },
      sa_head_id: { type: DataTypes.INTEGER, allowNull: true },
      sa_type: { type: DataTypes.STRING(20), allowNull: false },
      sa_category: { type: DataTypes.STRING(30), allowNull: false },
      sa_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
      sa_is_taxable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      sa_reason: { type: DataTypes.TEXT, allowNull: false },
      sa_status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "PENDING" },
      sa_approved_by: { type: DataTypes.INTEGER, allowNull: true },
      sa_approved_at: { type: DataTypes.DATE, allowNull: true },
      sa_action_remarks: { type: DataTypes.TEXT, allowNull: true },
      sa_applied_run_id: { type: DataTypes.INTEGER, allowNull: true },
      sa_created_by: { type: DataTypes.INTEGER, allowNull: true },
      sa_created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      sa_updated_by: { type: DataTypes.INTEGER, allowNull: true },
      sa_updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    { tableName: "salary_adjustment", timestamps: false, freezeTableName: true }
  );
  return SalaryAdjustment;
};