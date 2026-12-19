    module.exports = (sequelize, DataTypes) => {
    const IST_NOW = sequelize.literal("(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')");

    return sequelize.define(
        "ApprovalWorkflow",
        {
        id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
        request_type_id: { type: DataTypes.BIGINT, allowNull: false },
        workflow_name: { type: DataTypes.STRING(150), allowNull: false },
        description: { type: DataTypes.TEXT, allowNull: true },
        version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
        is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
        created_by: { type: DataTypes.BIGINT, allowNull: true },
        updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: IST_NOW },
        updated_by: { type: DataTypes.BIGINT, allowNull: true },
        },
        { tableName: "approval_workflows", timestamps: false }
    );
    };