module.exports = (sequelize, DataTypes) => {
  const PayrollComponentMaster = sequelize.define(
    "PayrollComponentMaster",
    {
      pcm_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
        allowNull: false,
      },
      pcm_code: {
        type: DataTypes.STRING(30),
        allowNull: false,
        unique: true,
      },
      pcm_name: {
        type: DataTypes.STRING(100),
        allowNull: false,
      },
      pcm_pct_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      pcm_calculation_type: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: "FIXED",
        validate: { isIn: [["FIXED", "PERCENTAGE"]] },
      },
      pcm_calculation_base: {
        type: DataTypes.STRING(30),
        allowNull: true,
        validate: { isIn: [["BASIC", "GROSS", "CTC"]] },
      },
      pcm_value: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0,
      },
      pcm_display_order: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
      },
      pcm_is_active: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      pcm_created_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      pcm_created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      pcm_updated_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      pcm_updated_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
    },
    {
      tableName: "payroll_component_master",
      timestamps: false,
      freezeTableName: true,
    }
  );

  return PayrollComponentMaster;
};