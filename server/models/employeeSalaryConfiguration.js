module.exports = (sequelize, DataTypes) => {
  const EmployeeSalaryConfiguration = sequelize.define(
    "EmployeeSalaryConfiguration",
    {
      esc_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
        allowNull: false,
      },
      esc_emp_id: {
        type: DataTypes.STRING(20),
        allowNull: false,
      },
      esc_pr_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      esc_annual_ctc: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
      },
      esc_monthly_ctc: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
      },
      esc_effective_from: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      esc_effective_to: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      esc_is_current: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      esc_remarks: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      esc_created_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      esc_created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      esc_updated_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      esc_updated_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
    },
    {
      tableName: "employee_salary_configuration",
      timestamps: false,
      freezeTableName: true,
    }
  );

  return EmployeeSalaryConfiguration;
};