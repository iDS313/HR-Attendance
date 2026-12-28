const { AsyncLocalStorage } = require("async_hooks");
const { sequelize } = require("./db/SequelizeDB");
const db = require("./models");
const { AuditLog, AUDITED, MASTERS, profileOf } = require("./auditModels");
const { logRequestType } = require("./hrSupportAudit");
const { logMaster } = require("./masterAudit");

const context = new AsyncLocalStorage();
const profileByModel = {}; // Sequelize model name -> profile
const auditContext = (req, res, next) => context.run(req, next);

// masters only: UserImage is an employee log, request types go to hr_support_logs
const MASTER_PROFILES = new Set(
  Object.keys(MASTERS)
    .filter((name) => !AUDITED.includes(name) && name !== "HrSupportRequestType")
    .map(profileOf)
);

// shared by the hooks and by raw SQL
const write = ({ profile, record, recordId, empId, status, transaction }) => {
  const req = context.getStore();
  const actorId = req?.user?.id ?? null;

  // HR Support request types go to hr_support_logs instead of audit_logs
  if (profile === "HrSupportRequestType") {
    return logRequestType(record, status, actorId, transaction);
  }

  // all masters go to the single master_logs table
  if (MASTER_PROFILES.has(profile)) {
    return logMaster(profile, recordId, status, actorId, transaction);
  }

  return AuditLog.create({
    status,
    profile,
    change_of_emp: empId ?? null,
    change_by_emp: actorId,
  }, { transaction });
};

// returns the status, or null if nothing changed
const getStatus = (keys, before, after) => {
  const fields = keys.filter(
    (key) =>
      // ignore updated_at, UpdatedAt, rst_updated_by...
      !/(created|updated)_?(at|by)$/i.test(key) &&
      JSON.stringify(before(key) ?? null) !== JSON.stringify(after(key) ?? null)
  );
  if (!fields.length) return null;

  // is_active, IsActive, pr_is_active...
  const activeField = fields.find((f) => /is_?active$/i.test(f));
  if (!activeField) return "Updated";
  return after(activeField) ? "Active" : "InActive";
};

/* ---------- Sequelize hooks ---------- */
const save = (status, row, options) =>
  write({
    profile: profileByModel[row.constructor.name],
    record: row.get({ plain: true }),
    recordId: row.get(row.constructor.primaryKeyAttribute),
    empId: row.get("pr_id"),
    status,
    transaction: options.transaction,
  });

const onCreate = (row, options) => save("Created", row, options);

const onUpdate = (row, options) => {
  const status = getStatus(row.changed() || [], (k) => row.previous(k), (k) => row.get(k));
  if (status) return save(status, row, options);
};

// there is no "Deleted" status, so a delete is logged as "Updated"
const onDelete = (row, options) => save("Updated", row, options);

// makes destroy({ where }) and Model.update() log each row too
const perRow = (options) => { options.individualHooks = true; };

/* ---------- Raw SQL (master controllers) ----------
   id = null for create. The query must end with RETURNING *  */
const audited = (name, id, sql, values) => {
  const [table, pk] = MASTERS[name];

  return sequelize.transaction(async (transaction) => {
    let before = null;
    if (id != null) {
      const [found] = await sequelize.query(
        `SELECT * FROM "${table}" WHERE "${pk}" = $1 FOR UPDATE`,
        { bind: [id], transaction }
      );
      before = found[0];
    }

    const [rows] = await sequelize.query(sql, { bind: values, transaction });
    const after = rows[0];

    if (after) {
      const status = before
        ? getStatus(Object.keys(after), (k) => before[k], (k) => after[k])
        : "Created";

      if (status) {
        await write({
          profile: profileOf(name),
          record: after,
          recordId: after[pk],
          empId: after.pr_id,
          status,
          transaction,
        });
      }
    }
    return { rows }; // same shape as db.query
  });
};

// call once at startup
const initAudit = async () => {
  for (const name of new Set([...AUDITED, ...Object.keys(MASTERS)])) {
    const Model = db[name];
    if (!Model) continue;
    profileByModel[Model.name] = profileOf(name);
    Model.addHook("afterCreate", onCreate);
    Model.addHook("afterUpdate", onUpdate);
    Model.addHook("afterDestroy", onDelete);
    Model.addHook("beforeBulkCreate", (rows, options) => perRow(options));
    Model.addHook("beforeBulkUpdate", perRow);
    Model.addHook("beforeBulkDestroy", perRow);
  }
  // table and serial trigger come from sql/01_create_audit_logs.sql
};

module.exports = { initAudit, auditContext, audited };