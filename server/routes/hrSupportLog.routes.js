const express = require("express");
const auth = require("../middlewares/authMiddleware");
const { isAdmin } = require("../middlewares/roleMiddleware");
const { getHrSupportLogs } = require("../controllers/hrSupportLog.controller");

const router = express.Router();

router.get("/", auth, isAdmin, getHrSupportLogs);

module.exports = router;