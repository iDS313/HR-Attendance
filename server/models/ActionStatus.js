const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');

const ActionStatus = sequelize.define(
    'ActionStatus',
    {
        action_status_record_id: {
            type: DataTypes.BIGINT,
            primaryKey: true,
            autoIncrement: true
        },
        action_status_name: {
            type: DataTypes.STRING(20)
        },
        action_status_created_by: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        action_status_created_at: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW
        },
        action_status_updated_by: {
            type: DataTypes.INTEGER,
            allowNull: true
        },
        action_status_updated_at: {
            type: DataTypes.DATE,
            allowNull: false,
            defaultValue: DataTypes.NOW
        }
    },
    {
        tableName: 'action_status',
        timestamps: false
    }
);

module.exports = ActionStatus;