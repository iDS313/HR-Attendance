module.exports = (sequelize, DataTypes) => {
  const PayrollComponentType = sequelize.define(
    "PayrollComponentType",
    {
      pct_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
        allowNull: false,
      },
      pct_name: {
        type: DataTypes.STRING(50),
        allowNull: false,
        unique: true,
      },
      pct_is_active: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      pct_created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      pct_updated_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
    },
    {
      tableName: "payroll_component_type",
      timestamps: false,
      freezeTableName: true,
    }
  );

  return PayrollComponentType;
};