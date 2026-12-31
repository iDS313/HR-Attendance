module.exports = (sequelize, DataTypes) => {
    const MissingPunchAttendance = sequelize.define(
        'MissingPunchAttendance',
        {
            missing_punch_attendance_record_id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
            missing_punch_attendance_pr_id: { type: DataTypes.INTEGER },
            missing_punch_attendance_emp_id: { type: DataTypes.STRING(20), allowNull: false },
            missing_punch_attendance_attendance_date: { type: DataTypes.DATEONLY, allowNull: false },
            missing_punch_attendance_daily_attendance_id: { type: DataTypes.BIGINT },
            missing_punch_attendance_available_punch: { type: DataTypes.DATE },
            missing_punch_attendance_action_status: { type: DataTypes.BIGINT },
            missing_punch_attendance_leave_request_id: { type: DataTypes.BIGINT },
            missing_punch_attendance_regularization_id: { type: DataTypes.BIGINT },
            missing_punch_attendance_shift_id: { type: DataTypes.INTEGER },
            missing_punch_attendance_shift_code: { type: DataTypes.STRING(50) },
            missing_punch_attendance_shift_name: { type: DataTypes.STRING(100) },
            missing_punch_attendance_shift_start: { type: DataTypes.TIME },
            missing_punch_attendance_shift_end: { type: DataTypes.TIME },
            missing_punch_attendance_day_status_id: { type: DataTypes.INTEGER },
            missing_punch_attendance_is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
            missing_punch_attendance_created_at: { type: DataTypes.DATE },
            missing_punch_attendance_updated_at: { type: DataTypes.DATE },
            missing_punch_attendance_is_visible: { type: DataTypes.BOOLEAN,  allowNull: false, defaultValue: true},
        },
        { tableName: 'missing_punch_attendance', schema: 'public', timestamps: false }
    );
    return MissingPunchAttendance;
};