module.exports = (sequelize, DataTypes) => {
    const LateEarlyAttendance = sequelize.define(
        'LateEarlyAttendance',
        {
            late_early_attendance_record_id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
            late_early_attendance_pr_id: { type: DataTypes.INTEGER },
            late_early_attendance_emp_id: { type: DataTypes.STRING(20), allowNull: false },
            late_early_attendance_attendance_date: { type: DataTypes.DATEONLY, allowNull: false },
            late_early_attendance_daily_attendance_id: { type: DataTypes.BIGINT },
            late_early_attendance_punch_in: { type: DataTypes.DATE },
            late_early_attendance_punch_out: { type: DataTypes.DATE },
            late_early_attendance_late_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
            late_early_attendance_is_early_go: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
            late_early_attendance_is_late_come: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
            late_early_attendance_early_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
            late_early_attendance_action_status: { type: DataTypes.INTEGER },
            late_early_attendance_leave_request_id: { type: DataTypes.BIGINT },
            late_early_attendance_regularization_id: { type: DataTypes.BIGINT },
            late_early_attendance_shift_id: { type: DataTypes.INTEGER },
            late_early_attendance_shift_code: { type: DataTypes.STRING(50) },
            late_early_attendance_shift_name: { type: DataTypes.STRING(100) },
            late_early_attendance_shift_start: { type: DataTypes.TIME },
            late_early_attendance_shift_end: { type: DataTypes.TIME },
            late_early_attendance_day_status_id: { type: DataTypes.INTEGER },
            late_early_attendance_is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
            late_early_attendance_created_at: { type: DataTypes.DATE },
            late_early_attendance_updated_at: { type: DataTypes.DATE },
            late_early_attendance_is_visible: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true }
        },
        { tableName: 'late_early_attendance', schema: 'public', timestamps: false }
    );
    return LateEarlyAttendance;
};