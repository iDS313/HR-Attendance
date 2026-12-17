
module.exports = (sequelize, DataTypes) => {
  const EmpTaxDetails = sequelize.define(
    "Emp_tax_details",
    {
      pr_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        allowNull: false,
        references: {
          model: "personal",
          key: "pr_id",
        },
        onUpdate: "CASCADE",
        onDelete: "CASCADE",
      },

      etd_pan_number: {
        type: DataTypes.STRING(10),
        allowNull: true,
      },

      etd_uan_number: {
        type: DataTypes.STRING(12),
        allowNull: true,
      },

      etd_esi_number: {
        type: DataTypes.STRING(10),
        allowNull: true,
      },

      etd_created_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },

      etd_updated_at: {
        type: DataTypes.DATE,
        allowNull: true,
      },

      etd_created_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },

      etd_updated_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
    },
    {
      tableName: "Emp_tax_details",
      timestamps: false,
      freezeTableName: true,
    }
  );

  return EmpTaxDetails;
};
