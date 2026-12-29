console.log("DB FILE LOADED");

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "..", "..", ".env") });
const { Pool, types } = require("pg"); // 1. Change Client to Pool
types.setTypeParser(1082, (value) => value);
console.log({
  host: process.env.PSQL_HOST,
  port: process.env.PSQL_USER,
  user: process.env.PSQL_PORT,
  password: process.env.PSQL_PASSWORD,
  database: process.env.PSQL_DATABASE,
});
const db = new Pool({
  host: process.env.PSQL_HOST,
  user: process.env.PSQL_USER,
  port: process.env.PSQL_PORT,
  password: process.env.PSQL_PASSWORD,
  database: process.env.PSQL_DATABASE,
  // Recommended additions:
  max: 20, // Max number of clients in the pool
  idleTimeoutMillis: 30000, // Close idle clients after 30 seconds
  connectionTimeoutMillis: 2000, // Return an error if a connection takes too long
});

// With a Pool, you don't actually NEED a manual "connectDB" function
// because the pool handles connecting automatically when you run a query.
const connectDB = async () => {
  try {
    const client = await db.connect();
    console.log("PostgreSQL Connected (Pool)");
    client.release(); // Crucial: Release it back to the pool!
  } catch (err) {
    console.error("DB Connection Error:", err.message);
    process.exit(1);
  }
};

module.exports = { db, connectDB };
