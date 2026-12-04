module.exports = (sequelize, DataTypes) => {
  const EmployeeSalaryConfig = sequelize.define(
    "employee_salary_config",
    {
      esc_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      esc_pr_id: { type: DataTypes.INTEGER, allowNull: false },
      esc_ctc_annual: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
      esc_ctc_monthly: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
      esc_effective_from: { type: DataTypes.DATEONLY, allowNull: false },
      esc_effective_to: { type: DataTypes.DATEONLY, allowNull: true },
      esc_is_current: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      esc_remarks: { type: DataTypes.TEXT, allowNull: true },
      esc_created_by: { type: DataTypes.INTEGER, allowNull: true },
      esc_created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      esc_updated_by: { type: DataTypes.INTEGER, allowNull: true },
      esc_updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    { tableName: "employee_salary_config", timestamps: false, freezeTableName: true }
  );
  return EmployeeSalaryConfig;
};