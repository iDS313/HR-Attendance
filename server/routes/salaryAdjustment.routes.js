const router = require("express").Router();
const ctrl = require("../controllers/salaryAdjustment.controller");
// const auth = require("../middleware/auth");   // same auth as steps 1-2: router.use(auth);

// fixed paths first, "/:id" last
router.get("/summary", ctrl.summary);
router.get("/", ctrl.list);
router.get("/:id", ctrl.getById);
router.post("/", ctrl.create);
router.put("/:id", ctrl.update);
router.patch("/:id/approve", ctrl.approve);
router.patch("/:id/reject", ctrl.reject);
router.patch("/:id/cancel", ctrl.cancel);

module.exports = router;