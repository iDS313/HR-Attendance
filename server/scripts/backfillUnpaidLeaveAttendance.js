
require("dotenv").config();

const { sequelize } = require("../db/SequelizeDB");

const {
    linkUnpaidLeaveRecords
} = require("../services/unpaidLeaveAttendanceService");

async function backfillUnpaidLeaveAttendance() {
    try {
        console.log("Connecting to PostgreSQL...");

        await sequelize.authenticate();

        console.log("Database connected successfully.");
        console.log("Starting LWP backfill for the last 3 months...");

        const result = await linkUnpaidLeaveRecords();

        console.log("----------------------------------------");
        console.log("LWP BACKFILL COMPLETED");
        console.log("----------------------------------------");
        console.log("Success:", result.success);
        console.log("Message:", result.message);

    } catch (error) {
        console.error("----------------------------------------");
        console.error("LWP BACKFILL FAILED");
        console.error("----------------------------------------");
        console.error("Error:", error.message);
        console.error(error.stack);

        process.exitCode = 1;

    } finally {
        await sequelize.close();
    }
}

backfillUnpaidLeaveAttendance();
