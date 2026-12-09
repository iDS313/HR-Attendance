const router = require("express").Router();
const ctrl = require("../controllers/payrollHead.controller");
// const auth = require("../middleware/auth");   // add your auth middleware: router.use(auth);

router.get("/", ctrl.list);
router.get("/v2", ctrl.listV2);
router.get("/:id", ctrl.getById);
router.post("/", ctrl.create);
router.put("/:id", ctrl.update);
router.patch("/:id/status", ctrl.setStatus);

module.exports = router;

// In app.js / routes index:
// app.use("/api/payroll/heads", require("./routes/payrollHead.routes"));