const express = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const { isAdmin } = require("../middlewares/roleMiddleware");
const controller = require("../controllers/approvalWorkflowController");

const router = express.Router();
router.use(authMiddleware, isAdmin);

router.get("/approver-types", controller.approverTypes);
router.get("/", controller.list);
router.post("/", controller.create);
router.get("/:id", controller.details);
router.put("/:id", controller.update);
router.post("/:id/activate", controller.activate);
router.post("/:id/deactivate", controller.deactivate);
router.post("/:id/steps", controller.addStep);
router.put("/:id/steps/:stepId", controller.updateStep);
router.delete("/:id/steps/:stepId", controller.deleteStep);

module.exports = router;
