module.exports = (sequelize, DataTypes) => {
  const MonthlyAttendance = sequelize.define(
    "MonthlyAttendance",
    {
      id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        autoIncrement: true,
        allowNull: false,
      },

      attendance_date: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },

      punch_in: {
        type: DataTypes.STRING,
        allowNull: true,
      },

      punch_out: {
        type: DataTypes.STRING,
        allowNull: true,
      },

      total_hours: {
        type: DataTypes.STRING,
        allowNull: true,
        defaultValue: "00:00:00",
      },

      expected_hours: {
        type: DataTypes.STRING,
        allowNull: true,
        defaultValue: "09:00:00",
      },
        shift_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },

      created_at: {
        type: DataTypes.DATE,
        allowNull: true,
        defaultValue: DataTypes.NOW,
      },

      updated_at: {
        type: DataTypes.DATE,
        allowNull: true,
        defaultValue: DataTypes.NOW,
      },

      emp_id: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },

      late_arrival: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },

      is_late_arrived: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
      },

      early_go: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },

      is_early_gone: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
      },

      status_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },

      is_regularized: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },

      regularization_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },

      regularized_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },

      regularized_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },

      // ---- Versioned rows --------------------------------------------------
      // Every regularization inserts a NEW row. Exactly one row per
      // (emp_id, attendance_date) is current (partial unique index in the DB).
      // See services/attendanceVersioning.js
      is_current: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },

      superseded_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      shift_id: {
        type: DataTypes.INTEGER, // use the same type as in DailyAttendance
        allowNull: true,
      },

      superseded_by_regularization_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
    },
    {
      tableName: "monthly_attendance",
      timestamps: false,

      // Normal finds, counts and includes only see the CURRENT version of a day.
      // Use MonthlyAttendance.unscoped() to read history (superseded or reverted rows).
      defaultScope: {
        where: { is_current: true },
      },
    }
  );

  return MonthlyAttendance;
};