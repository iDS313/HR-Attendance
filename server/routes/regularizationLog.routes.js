const router = require("express").Router();
const { getRegularizationLogs } = require("../controllers/regularizationLog.controller");

router.get("/", getRegularizationLogs);

module.exports = router;