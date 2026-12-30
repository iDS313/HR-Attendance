const router = require("express").Router();
const { getLeaveLogs, getLeaveLogHistory } = require("../controllers/leaveLog.controller");

router.get("/", getLeaveLogs);
router.get("/:leaveRequestId", getLeaveLogHistory);

module.exports = router;