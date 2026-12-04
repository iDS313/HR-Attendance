const router = require("express").Router();
const ctrl = require("../controllers/employeeSalaryConfig.controller");
// const auth = require("../middleware/auth");   // same auth as step 1 routes: router.use(auth);

// NOTE: fixed paths must stay above "/:prId"
router.get("/employees", ctrl.employees);
router.post("/preview", ctrl.preview);
router.get("/history/:prId", ctrl.history);
router.get("/:prId", ctrl.getCurrent);
router.post("/", ctrl.save);

module.exports = router;