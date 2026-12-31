module.exports = (sequelize, DataTypes) => {
    const HalfDayAttendance = sequelize.define(
        'HalfDayAttendance',
        {
            half_day_attendance_record_id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
            half_day_attendance_pr_id: { type: DataTypes.INTEGER },
            half_day_attendance_emp_id: { type: DataTypes.STRING(20), allowNull: false },
            half_day_attendance_attendance_date: { type: DataTypes.DATEONLY, allowNull: false },
            half_day_attendance_daily_attendance_id: { type: DataTypes.BIGINT },
            half_day_attendance_punch_in: { type: DataTypes.DATE },
            half_day_attendance_punch_out: { type: DataTypes.DATE },
            half_day_attendance_total_hours: { type: DataTypes.STRING },     // INTERVAL (read only)
            half_day_attendance_expected_hours: { type: DataTypes.STRING },  // INTERVAL (read only)
            half_day_attendance_half_day_session: { type: DataTypes.STRING(12) },
            half_day_attendance_action_status: { type: DataTypes.INTEGER },
            half_day_attendance_leave_request_id: { type: DataTypes.BIGINT },
            half_day_attendance_regularization_id: { type: DataTypes.BIGINT },
            half_day_attendance_shift_id: { type: DataTypes.INTEGER },
            half_day_attendance_shift_code: { type: DataTypes.STRING(50) },
            half_day_attendance_shift_name: { type: DataTypes.STRING(100) },
            half_day_attendance_shift_start: { type: DataTypes.TIME },
            half_day_attendance_shift_end: { type: DataTypes.TIME },
            half_day_attendance_day_status_id: { type: DataTypes.INTEGER },
            half_day_attendance_is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
            half_day_attendance_created_at: { type: DataTypes.DATE },
            half_day_attendance_updated_at: { type: DataTypes.DATE },
            half_day_attendance_is_visible: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true }
        },
        {
            tableName: 'half_day_attendance',
            schema: 'public',
            timestamps: false
        }
    );
    return HalfDayAttendance;
};