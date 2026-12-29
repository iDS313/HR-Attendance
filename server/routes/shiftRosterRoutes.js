const express = require("express");

const router = express.Router();
const auth = require("../middlewares/authMiddleware");

const controller = require("../controllers/shiftRosterController");

const rosterCalendar = require("../controllers/rosterCalendar.controller");

router.get("/employee/:pr_id/calendar", auth, rosterCalendar.getEmployeeCalendar);
router.put("/employee/:pr_id/range", auth, rosterCalendar.upsertEmployeeShiftRange);
router.delete("/employee/:pr_id/range", auth, rosterCalendar.clearEmployeeShiftRange);

router.post(
  "/",
  auth,
  controller.assignShift
);

router.get(
  "/",
  controller.getRosterList
);

router.get(
  "/days",
  controller.getRosterDays
);

router.patch(
  "/days/:day_id",
  auth,
  controller.updateRosterDay
);

router.delete(
  "/days/:day_id",
  auth,
  controller.deleteRosterDay
);

router.get(
  "/employee/:pr_id",
  controller.getEmployeeShiftHistory
);

router.get(
  "/employee/:pr_id/current",
  controller.getCurrentEmployeeShift
);

router.get(
  "/employee/:pr_id/date/:date",
  controller.getEmployeeShiftByDate
);

router.put(
  "/:roster_id/change",
  auth,
  controller.changeEmployeeShift
);

router.put(
  "/:roster_id/close",
  auth,
  controller.closeEmployeeShift
);

module.exports = router;
