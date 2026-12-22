const db = require("./models");

const lookup = (table, idCol, nameCol) =>
  `SELECT "${idCol}" AS id, "${nameCol}" AS name FROM "${table}" WHERE "${idCol}" = ANY($1::int[])`;

const PERSON = `SELECT pr_id AS id, CONCAT(pr_first_name, ' ', pr_last_name) AS name
                FROM personal WHERE pr_id = ANY($1::int[])`;

const ORG_PERSON = `SELECT o.or_id AS id, CONCAT(p.pr_first_name, ' ', p.pr_last_name) AS name
                    FROM organizations o JOIN personal p ON p.pr_id = o.pr_id
                    WHERE o.or_id = ANY($1::int[])`;

const HIDDEN = /(created|updated)_?by$/i;

const OWN_ID = { City: "city_id", State: "state_id", Country: "country_id" };

// column name in the log -> query that returns { id, name }
const FIELDS = {
  // Personal
  pr_gender_id: lookup("gender_master", "gender_id", "gender_name"),
  pr_blood_group_id: lookup("blood_group_master", "blood_group_id", "blood_group_name"),
  pr_marital_status_id: lookup("marital_status_master", "marital_status_id", "marital_status_name"),
  pr_nationality_id: lookup("nationality_master", "nationality_id", "nationality_name"),

  // Organizations
  or_employee_type_id: lookup("employee_type_master", "employee_type_id", "employee_type_name"),
  or_department_id: lookup("department_master", "DepartmentId", "DepartmentName"),
  or_designation_id: lookup("designation_master", "designation_id", "designation_name"),
  or_company_id: lookup("companies_master", "cpt_id", "cpt_name"),
  or_vendor_id: lookup("vendor_master", "id", "vendor_name"),
  or_reporting_to_id: ORG_PERSON,

  // Education, Experience, Contact, Bank, Document
  ed_degree_id: lookup("degree_master", "degree_id", "degree_name"),
  ex_designation_id: lookup("designation_master", "designation_id", "designation_name"),
  ct_contact_type_id: lookup("contact_type_master", "contact_type_id", "contact_type_name"),
  ba_account_type_id: lookup("bank_account_types", "id", "account_type_name"),
  dc_document_type_id: lookup("document_type_master", "document_type_id", "document_type_name"),
  rl_role_id: lookup("usr_role_master", "rm_role_id", "rm_role_name"), 

  // Masters
  country_id: lookup("country_master", "country_id", "country_name"),
  state_id: lookup("state_master", "state_id", "state_name"),
  city_id: lookup("city_master", "city_id", "city_name"),
  branch_company_id: lookup("companies_master", "cpt_id", "cpt_name"),
  parent_branch_id: lookup("branch_master", "branch_id", "branch_name"),
  cpt_country_id: lookup("country_master", "country_id", "country_name"),
  cpt_state_id: lookup("state_master", "state_id", "state_name"),
  cpt_city_id: lookup("city_master", "city_id", "city_name"),
  lt_emptype: lookup("employee_type_master", "employee_type_id", "employee_type_name"),
  vendor_type_id: lookup("vendor_master", "id", "vendor_name"),
  employee_id: PERSON,

};

const addNames = async (logs, model) => {
  const wanted = {};
  for (const log of logs) {
    for (const data of [log.old_data, log.new_data]) {
      if (!data) continue;
      for (const [field, value] of Object.entries(data)) {
        const id = Number(value);
        if (FIELDS[field] && field !== OWN_ID[model] && value !== null && Number.isInteger(id)) {
          (wanted[field] ??= new Set()).add(id);
        }
      }
    }
  }

  const names = {};
  await Promise.all(
    Object.entries(wanted).map(async ([field, ids]) => {
      try {
        const [found] = await db.sequelize.query(FIELDS[field], { bind: [[...ids]] });
        names[field] = Object.fromEntries(found.map((r) => [String(r.id), r.name]));
      } catch (error) {
        console.warn(`Audit name lookup failed for ${field}:`, error.message);
        names[field] = {};
      }
    })
  );

  // pr_blood_group_id -> pr_blood_group, lt_emptype -> lt_emptype_name
  const labelKey = (key) => {
    const label = key.replace(/_id$/i, "");
    return label === key ? `${key}_name` : label;
  };

  const decorate = (data) => {
    if (!data) return data;
    const out = {};
    for (const [key, value] of Object.entries(data)) {
      if (HIDDEN.test(key)) continue;
      const name = names[key] && value !== null ? names[key][String(value)] : null;
      if (name === null || name === undefined) {
        out[key] = value; // no name found, so keep the id
      } else {
        out[labelKey(key)] = name; // the id is replaced by its name
      }
    }
    return out;
  };

  return logs.map((log) => ({
    ...log,
    old_data: decorate(log.old_data),
    new_data: decorate(log.new_data),
  }));
};

module.exports = { addNames };