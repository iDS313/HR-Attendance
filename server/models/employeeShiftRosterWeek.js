module.exports = (sequelize, DataTypes) => {
  const EmployeeShiftRosterWeek = sequelize.define(
    "EmployeeShiftRosterWeek",
    {
      esrw_id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
      },
      esrw_roster_id: {
        type: DataTypes.BIGINT,
        allowNull: false,
      },
      esrw_week_number: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      esrw_week_year: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      esrw_week_start_date: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      esrw_week_end_date: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      esrw_createdat: {
        type: DataTypes.DATE,
        defaultValue: DataTypes.NOW,
      },
      esrw_createdby: {
        type: DataTypes.BIGINT,
        allowNull: true,
      },
    },
    {
      tableName: "employee_shift_roster_week",
      timestamps: false,
    }
  );

  return EmployeeShiftRosterWeek;
};