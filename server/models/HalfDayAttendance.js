const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const HalfDayAttendance = sequelize.define(
    'HalfDayAttendance',
    {
        half_day_attendance_record_id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true
        },
        half_day_attendance_pr_id: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        half_day_attendance_emp_id: {
            type: DataTypes.STRING(20),
            allowNull: false
        },
        half_day_attendance_attendance_date: {
            type: DataTypes.DATEONLY,
            allowNull: false
        },
        half_day_attendance_daily_attendance_id: {
            type: DataTypes.BIGINT,
            allowNull: true
        },
        half_day_attendance_punch_in: DataTypes.DATE,
        half_day_attendance_punch_out: DataTypes.DATE,

        // PostgreSQL INTERVAL columns
        half_day_attendance_total_hours: DataTypes.STRING,
        half_day_attendance_expected_hours: DataTypes.STRING,

        half_day_attendance_half_day_session: {
            type: DataTypes.STRING(12),
            allowNull: true
        },
        half_day_attendance_action_status: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        half_day_attendance_leave_request_id: {
            type: DataTypes.BIGINT,
            allowNull: true
        },
        half_day_attendance_regularization_id: {
            type: DataTypes.BIGINT,
            allowNull: true
        },
        half_day_attendance_is_active: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: true
        },
        half_day_attendance_created_at: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW
        },
        half_day_attendance_updated_at: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW
        }
    },
    {
        tableName: 'half_day_attendance',
        timestamps: false
    }
);

module.exports = HalfDayAttendance;