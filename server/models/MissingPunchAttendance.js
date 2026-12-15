const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const MissingPunchAttendance = sequelize.define(
    'MissingPunchAttendance',
    {
        missing_punch_attendance_record_id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true
        },
        missing_punch_attendance_pr_id: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        missing_punch_attendance_emp_id: {
            type: DataTypes.STRING(20),
            allowNull: false
        },
        missing_punch_attendance_attendance_date: {
            type: DataTypes.DATEONLY,
            allowNull: false
        },
        missing_punch_attendance_daily_attendance_id: {
            type: DataTypes.BIGINT,
            allowNull: true
        },
        missing_punch_attendance_available_punch: {
            type: DataTypes.DATE,
            allowNull: true
        },
        missing_punch_attendance_action_status: {
            type: DataTypes.BIGINT,
            allowNull: true
        },
        missing_punch_attendance_leave_request_id: {
            type: DataTypes.BIGINT,
            allowNull: true
        },
        missing_punch_attendance_regularization_id: {
            type: DataTypes.BIGINT,
            allowNull: true
        },
        missing_punch_attendance_is_active: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: true
        },
        missing_punch_attendance_created_at: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW
        },
        missing_punch_attendance_updated_at: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW
        }
    },
    {
        tableName: 'missing_punch_attendance',
        timestamps: false
    }
);

module.exports = MissingPunchAttendance;