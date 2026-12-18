module.exports = (sequelize, DataTypes) => {
    const nowIst = sequelize.literal("NOW() AT TIME ZONE 'Asia/Kolkata'");

    return sequelize.define(
        'ActionStatus',
        {
            action_status_record_id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
            action_status_name: { type: DataTypes.STRING(20), allowNull: true },
            action_status_created_by: { type: DataTypes.INTEGER, allowNull: true },
            action_status_created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: nowIst },
            action_status_updated_by: { type: DataTypes.INTEGER, allowNull: true },
            action_status_updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: nowIst }
        },
        { tableName: 'action_status', timestamps: false }
    );
};