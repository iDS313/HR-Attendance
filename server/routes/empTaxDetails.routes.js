const express = require("express");
const router = express.Router();

const {
  getEmployeeTaxDetails,
  upsertEmployeeTaxDetails,
} = require("../controllers/empTaxDetails.controller");

router.get("/:employee_id/tax-details", getEmployeeTaxDetails);

router.put("/:employee_id/tax-details", upsertEmployeeTaxDetails);

module.exports = router;