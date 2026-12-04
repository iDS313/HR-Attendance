module.exports = (sequelize, DataTypes) => {
  const PayrollHeadMaster = sequelize.define(
    "payroll_head_master",
    {
      ph_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      ph_code: { type: DataTypes.STRING(30), allowNull: true, unique: true },
      ph_name: { type: DataTypes.STRING(100), allowNull: false },
      ph_type: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [["EARNING", "DEDUCTION"]] } },
      ph_calc_type: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [["PERCENTAGE", "FIXED"]] } },
      ph_value: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
      ph_based_on: {
        type: DataTypes.STRING(30),
        allowNull: false,
        validate: { isIn: [["CTC_ANNUAL", "BASIC", "GROSS", "TAXABLE", "MONTHLY"]] },
      },
      ph_display_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      ph_is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      ph_created_by: { type: DataTypes.INTEGER, allowNull: true },
      ph_created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      ph_updated_by: { type: DataTypes.INTEGER, allowNull: true },
      ph_updated_at: { type: DataTypes.DATE, allowNull: true },
    },
    { tableName: "payroll_head_master", timestamps: false, freezeTableName: true }
  );
  return PayrollHeadMaster;
};