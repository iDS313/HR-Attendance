const express = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const controller = require("../controllers/approvalController");

const router = express.Router();
router.use(authMiddleware);

router.get("/pending", controller.pending);
router.get("/submitted", controller.submitted);
router.get("/status/:status", controller.byStatus);
router.get("/instances/:instanceId", controller.instanceDetails);
router.get("/:requestType/:requestId/history", controller.history);
router.get("/:requestType/:requestId", controller.details);
router.post("/:requestType/:requestId/approve", controller.action("approve"));
router.post("/:requestType/:requestId/reject", controller.action("reject"));

module.exports = router;
