module.exports = (sequelize, DataTypes) => {
  const MonthlyPayrollDetail = sequelize.define(
    "MonthlyPayrollDetail",
    {
      mpd_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      mpd_mp_id: { type: DataTypes.INTEGER, allowNull: false },
      mpd_pcm_id: { type: DataTypes.INTEGER, allowNull: true },
      mpd_component_code: { type: DataTypes.STRING(30), allowNull: false },
      mpd_component_name: { type: DataTypes.STRING(100), allowNull: false },
      mpd_component_type: { type: DataTypes.STRING(20), allowNull: false },
      mpd_calculation_type: { type: DataTypes.STRING(20), allowNull: true },
      mpd_configured_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
      mpd_calculated_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
      mpd_adjustment_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
      mpd_final_amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
      mpd_remarks: { type: DataTypes.TEXT, allowNull: true },
      mpd_esa_id: { type: DataTypes.INTEGER, allowNull: true },
    },
    { tableName: "monthly_payroll_detail", timestamps: false, freezeTableName: true }
  );

  return MonthlyPayrollDetail;
};