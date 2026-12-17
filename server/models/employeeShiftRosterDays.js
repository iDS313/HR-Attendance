module.exports = (sequelize, DataTypes) => {
  const EmployeeShiftRosterDays = sequelize.define(
    "EmployeeShiftRosterDays",
    {
      esrd_id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
      },
      esrd_roster_id: {
        type: DataTypes.BIGINT,
        allowNull: false,
      },
      esrd_week_id: {
        type: DataTypes.BIGINT,
        allowNull: false,
      },
      esrd_pr_id: {
        type: DataTypes.BIGINT,
        allowNull: false,
      },
      esrd_shift_id: {
        type: DataTypes.BIGINT,
        allowNull: true,
      },
      esrd_date: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      esrd_day_name: {
        type: DataTypes.STRING(15),
        allowNull: false,
      },
      esrd_day_type: {
        type: DataTypes.STRING(20),
        defaultValue: "WORKING",
      },
      esrd_isact: {
        type: DataTypes.BOOLEAN,
        defaultValue: true,
      },
      esrd_createdat: {
        type: DataTypes.DATE,
        defaultValue: DataTypes.NOW,
      },
      esrd_createdby: {
        type: DataTypes.BIGINT,
        allowNull: true,
      },
      esrd_updatedat: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      esrd_updatedby: {
        type: DataTypes.BIGINT,
        allowNull: true,
      },
    },
    {
      tableName: "employee_shift_roster_days",
      timestamps: false,
    }
  );

  return EmployeeShiftRosterDays;
};