
module.exports = (sequelize, DataTypes) => {
  const EmployeeSalaryComponent = sequelize.define(
    "EmployeeSalaryComponent",
    {
      escd_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
        allowNull: false,
      },

      escd_esc_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },

      escd_pcm_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },

      escd_component_type: {
        type: DataTypes.STRING(20),
        allowNull: false,
        validate: {
          isIn: [["EARNING", "DEDUCTION"]],
        },
      },

      escd_calculation_type: {
        type: DataTypes.STRING(20),
        allowNull: false,
        validate: {
          isIn: [["FIXED", "PERCENTAGE"]],
        },
      },

      escd_calculation_base: {
        type: DataTypes.STRING(30),
        allowNull: true,
        validate: {
          isIn: [["BASIC", "GROSS", "CTC"]],
        },
      },

      escd_value: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
      },

      escd_monthly_amount: {
        type: DataTypes.DECIMAL(14, 2),
        allowNull: false,
        defaultValue: 0,
      },

      escd_annual_amount: {
        type: DataTypes.DECIMAL(14, 2),
        allowNull: false,
        defaultValue: 0,
      },

      escd_created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      escd_override_amount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
        defaultValue: null,
      },
    },
    {
      tableName: "employee_salary_component_itd",
      timestamps: false,
      freezeTableName: true,
    }
  );

  return EmployeeSalaryComponent;
};
