module.exports = (sequelize, DataTypes) => {
  const EmployeeSalaryAdjustment = sequelize.define(
    "EmployeeSalaryAdjustment",
    {
      esa_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      esa_pr_id: { type: DataTypes.INTEGER, allowNull: false },
      esa_adjustment_type: { type: DataTypes.STRING(40), allowNull: false },
      esa_pct_id: { type: DataTypes.INTEGER, allowNull: false },
      esa_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
      esa_applied_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
      esa_balance_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
      esa_payroll_month: { type: DataTypes.INTEGER, allowNull: false },
      esa_payroll_year: { type: DataTypes.INTEGER, allowNull: false },
      esa_status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "PENDING" },
      esa_reason: { type: DataTypes.TEXT, allowNull: false },
      esa_remarks: { type: DataTypes.TEXT, allowNull: true },
      esa_mp_id: { type: DataTypes.INTEGER, allowNull: true },
      esa_created_by: { type: DataTypes.INTEGER, allowNull: false },
      esa_created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      esa_updated_by: { type: DataTypes.INTEGER, allowNull: true },
      esa_updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    { tableName: "employee_salary_adjustment", timestamps: false, freezeTableName: true }
  );

  return EmployeeSalaryAdjustment;
};