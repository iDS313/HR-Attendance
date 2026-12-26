const express = require("express");
const auth = require("../middlewares/authMiddleware");

const {
  createHoliday,
  getHolidayById,
  getAllHolidays,
  getPaginatedHolidays,
  updateHoliday,
  deleteHoliday,
} = require("../controllers/holiday.controller");

const router = express.Router();

router.post("/", auth, createHoliday);

router.get("/", getAllHolidays);

router.get("/paginated", getPaginatedHolidays);

router.get("/:id", getHolidayById);

router.put("/:id", auth, updateHoliday);

router.delete("/:id", auth, deleteHoliday);

module.exports = router;