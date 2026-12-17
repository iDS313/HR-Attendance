module.exports = (sequelize, DataTypes) => {
  const EmployeeSalaryConfigDetail = sequelize.define(
    "employee_salary_config_detail",
    {
      escd_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      escd_esc_id: { type: DataTypes.INTEGER, allowNull: false },
      escd_head_id: { type: DataTypes.INTEGER, allowNull: false },
      escd_head_type: { type: DataTypes.STRING(20), allowNull: false },
      escd_calc_type: { type: DataTypes.STRING(20), allowNull: false },
      escd_value: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
      escd_based_on: { type: DataTypes.STRING(30), allowNull: false },

      // NEW
      escd_calculated_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 }, // rule result
      escd_override_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: true },                      // HR value
      escd_is_overridden: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },

      escd_monthly_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 }, // FINAL (payroll uses this)
      escd_annual_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
    },
    { tableName: "employee_salary_config_detail", timestamps: false, freezeTableName: true }
  );
  return EmployeeSalaryConfigDetail;
};