module.exports = (sequelize, DataTypes) => {
  const PayrollStatus = sequelize.define(
    "PayrollStatus",
    {
      ps_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
        allowNull: false,
      },
      ps_code: {
        type: DataTypes.STRING(20),
        allowNull: false,
        unique: true,
      },
      ps_is_active: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      ps_created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      ps_updated_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
    },
    {
      tableName: "payroll_status",
      timestamps: false,
      freezeTableName: true,
    }
  );

  return PayrollStatus;
};