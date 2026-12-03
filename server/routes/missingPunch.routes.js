
const express = require("express");
const router = express.Router();
const auth = require("../middlewares/authMiddleware");
const { isAdmin } = require("../middlewares/roleMiddleware");

// Controller
const {
  getMissingPunchReport,
} = require("../controllers/missingPunch.controller");

// ============================================================
// MISSING PUNCH REPORT
// ============================================================

// GET: Fetch missing punch report
// URL: /api/attendance/missing-punch
// Query Params:
//   period     = day | week | month | all
//   date       = YYYY-MM-DD (optional)
//   missingType = all | punch_in | punch_out | both
//   page       = 1
//   pageSize   = 10 | 20 | 50 | All

router.get("/missing-punch", auth, isAdmin, getMissingPunchReport);

// ============================================================
// EXPORT ROUTER
// ============================================================

module.exports = router;
