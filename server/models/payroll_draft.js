module.exports = (sequelize, DataTypes) => {
  const PayrollDraft = sequelize.define(
    "PayrollDraft",
    {
      pd_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      pd_pr_id: { type: DataTypes.INTEGER, allowNull: false },
      pd_year: { type: DataTypes.INTEGER, allowNull: false },
      pd_month: { type: DataTypes.INTEGER, allowNull: false },

      // snapshot of what was chosen at save time
      pd_esc_id: { type: DataTypes.INTEGER, allowNull: true },
      pd_attendance: { type: DataTypes.JSONB, allowNull: true },   // summaryToApi shape
      pd_lines: { type: DataTypes.JSONB, allowNull: true },        // array of line objects
      pd_totals: { type: DataTypes.JSONB, allowNull: true },       // { earnings, deductions, gross, net }
      pd_remarks: { type: DataTypes.TEXT, allowNull: true },
      pd_created_by: { type: DataTypes.INTEGER, allowNull: true },
      pd_updated_by: { type: DataTypes.INTEGER, allowNull: true },
    },
    {
      tableName: "employee_payroll_draft",
      timestamps: true,
      createdAt: "pd_created_at",
      updatedAt: "pd_updated_at",
      indexes: [
        { unique: true, fields: ["pd_pr_id", "pd_year", "pd_month"], name: "uq_payroll_draft_month" },
      ],
    }
  );
  return PayrollDraft;
};