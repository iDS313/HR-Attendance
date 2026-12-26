module.exports = (sequelize, DataTypes) => {
    return sequelize.define(
        'UnpaidLeaveAttendance',
        {
            unpaid_leave_attendance_record_id: {
                type: DataTypes.BIGINT,
                primaryKey: true,
                autoIncrement: true
            },

            unpaid_leave_attendance_pr_id: {
                type: DataTypes.INTEGER,
                allowNull: false
            },

            unpaid_leave_attendance_emp_id: {
                type: DataTypes.STRING(20),
                allowNull: false
            },

            unpaid_leave_attendance_date: {
                type: DataTypes.DATEONLY,
                allowNull: false
            },

            unpaid_leave_attendance_daily_attendance_id: {
                type: DataTypes.BIGINT,
                allowNull: true
            },

            unpaid_leave_attendance_leave_request_id: {
                type: DataTypes.BIGINT,
                allowNull: false
            },

            unpaid_leave_attendance_leave_type_id: {
                type: DataTypes.INTEGER,
                allowNull: false
            },

            unpaid_leave_attendance_expected_hours: {
                type: DataTypes.STRING(20),
                allowNull: true
            },

            unpaid_leave_attendance_days: {
                type: DataTypes.DECIMAL(4, 1),
                allowNull: false,
                defaultValue: 1
            },

            unpaid_leave_attendance_is_half_day: {
                type: DataTypes.BOOLEAN,
                allowNull: false,
                defaultValue: false
            },

            unpaid_leave_attendance_half_day: {
                type: DataTypes.STRING(12),
                allowNull: true
            },

            unpaid_leave_attendance_action_status: {
                type: DataTypes.INTEGER,
                allowNull: true
            },

            unpaid_leave_attendance_is_active: {
                type: DataTypes.BOOLEAN,
                allowNull: false,
                defaultValue: true
            },

            unpaid_leave_attendance_created_at: {
                type: DataTypes.DATE,
                allowNull: false,
                defaultValue: DataTypes.NOW
            },

            unpaid_leave_attendance_updated_at: {
                type: DataTypes.DATE,
                allowNull: false,
                defaultValue: DataTypes.NOW
            }
        },
        {
            tableName: 'unpaid_leave_attendance',
            timestamps: false
        }
    );
};