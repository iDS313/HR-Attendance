const express = require("express");
const auth = require("../middlewares/authMiddleware");
const { isAdmin } = require("../middlewares/roleMiddleware");
const { getMasterLogs } = require("../controllers/masterLog.controller");

const router = express.Router();

router.get("/", auth, isAdmin, getMasterLogs);

module.exports = router;