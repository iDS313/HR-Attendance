const fs = require("fs");
const path = require("path");
const { db } = require("../db/connectDB");

const file = process.argv[2];

if (!file) {
  console.error("Usage: node scripts/run-migration.js <path-to-sql-file>");
  process.exit(1);
}

(async () => {
  const sql = fs.readFileSync(path.resolve(file), "utf8");
  const client = await db.connect();

  try {
    console.log(`Running ${file} ...`);
    await client.query(sql);
    console.log("Migration completed successfully.");
  } catch (error) {
    console.error("Migration failed:", error.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await db.end();
  }
})();