const express = require("express");
const auth = require("../middlewares/authMiddleware");

const {
  createHolidayType,
  getHolidayTypeById,
  getAllHolidayTypes,
  getPaginatedHolidayTypes,
  updateHolidayType,
  deleteHolidayType,
} = require("../controllers/holidayType.controller");

const router = express.Router();

router.post("/", auth, createHolidayType);

router.get("/", getAllHolidayTypes);

router.get("/paginated", getPaginatedHolidayTypes);

router.get("/:id", getHolidayTypeById);

router.put("/:id", auth, updateHolidayType);

router.delete("/:id", auth, deleteHolidayType);

module.exports = router;