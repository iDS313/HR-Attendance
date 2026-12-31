
module.exports = (sequelize, DataTypes) =>
    sequelize.define(
        'AbsentAttendance',
        {
            absent_attendance_record_id: {
                type: DataTypes.BIGINT,
                primaryKey: true,
                autoIncrement: true
            },

            absent_attendance_pr_id: {
                type: DataTypes.INTEGER,
                allowNull: true
            },

            absent_attendance_emp_id: {
                type: DataTypes.STRING(20),
                allowNull: false
            },

            absent_attendance_attendance_date: {
                type: DataTypes.DATEONLY,
                allowNull: false
            },

            absent_attendance_daily_attendance_id: {
                type: DataTypes.BIGINT,
                allowNull: true
            },

            absent_attendance_expected_hours: {
                type: DataTypes.STRING,
                allowNull: true
            },

            absent_attendance_action_status: {
                type: DataTypes.INTEGER,
                allowNull: true
            },

            absent_attendance_leave_request_id: {
                type: DataTypes.BIGINT,
                allowNull: true
            },

            absent_attendance_regularization_id: {
                type: DataTypes.BIGINT,
                allowNull: true
            },

            absent_attendance_is_active: {
                type: DataTypes.BOOLEAN,
                allowNull: false,
                defaultValue: true
            },

            // NEW FIELD
            absent_attendance_is_visible: {
                type: DataTypes.BOOLEAN,
                allowNull: false,
                defaultValue: true
            },

            absent_attendance_created_at: {
                type: DataTypes.DATE,
                allowNull: false,
                defaultValue: DataTypes.NOW
            },

            absent_attendance_updated_at: {
                type: DataTypes.DATE,
                allowNull: false,
                defaultValue: DataTypes.NOW
            }
        },
        {
            tableName: 'absent_attendance',
            timestamps: false
        }
    );
