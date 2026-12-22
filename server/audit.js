const { AsyncLocalStorage } = require("async_hooks");
const { sequelize } = require("./db/SequelizeDB");
const db = require("./models");
const { logModels, MASTERS } = require("./auditModels");

const context = new AsyncLocalStorage();
const logByModel = {}; // Sequelize model name -> its log model
const auditContext = (req, res, next) => context.run(req, next);

const hide = (data) => {
  if (!data) return null;
  const copy = { ...data };
  if (copy.lg_password) copy.lg_password = "***";
  if (copy.ba_account_number) copy.ba_account_number = "****" + String(copy.ba_account_number).slice(-4);
  return copy;
};

// shared by the hooks and by raw SQL
const write = (Log, { recordId, prId, action, oldData, newData, transaction }) => {
  const req = context.getStore();
  return Log.create({
    record_id: String(recordId),
    pr_id: prId ?? null,
    action,
    old_data: hide(oldData),
    new_data: hide(newData),
    changed_by: req?.user?.id ?? null,
    api: req ? `${req.method} ${req.originalUrl}` : null,
  }, { transaction });
};

// returns only changed fields, or null if nothing changed
const diff = (keys, before, after) => {
  const oldData = {};
  const newData = {};
  for (const key of keys) {
    // updated_at, UpdatedAt, rst_updated_by...
    if (/(created|updated)_?(at|by)$/i.test(key)) continue;
    const a = before(key) ?? null;
    const b = after(key) ?? null;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    oldData[key] = a;
    newData[key] = b;
  }
  const fields = Object.keys(newData);
  if (!fields.length) return null;

  // is_active, IsActive, pr_is_active...
  const activeField = fields.find((f) => /is_?active$/i.test(f));
  const action = !activeField ? "UPDATE" : newData[activeField] ? "ACTIVE" : "INACTIVE";
  return { action, oldData, newData };
};

/* ---------- Sequelize hooks ---------- */
const save = (action, row, options, oldData, newData) =>
  write(logByModel[row.constructor.name], {
    recordId: row.get(row.constructor.primaryKeyAttribute),
    prId: row.get("pr_id"),
    action, oldData, newData,
    transaction: options.transaction,
  });

const onCreate = (row, options) =>
  save("ADDED", row, options, null, row.get({ plain: true }));

const onUpdate = (row, options) => {
  const change = diff(row.changed() || [], (k) => row.previous(k), (k) => row.get(k));
  if (change) return save(change.action, row, options, change.oldData, change.newData);
};

const onDelete = (row, options) =>
  save("UPDATED", row, options, row.get({ plain: true }), null);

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
      const change = before
        ? diff(Object.keys(after), (k) => before[k], (k) => after[k])
        : { action: "CREATE", oldData: null, newData: after };

      if (change) {
  await write(logModels[name], {
    recordId: after[pk],
    prId: after.pr_id,
    transaction,
    ...change
  });
}
    }
    return { rows }; // same shape as db.query
  });
};

// call once at startup
const initAudit = async () => {
  for (const [name, Log] of Object.entries(logModels)) {
    const Model = db[name];
    if (Model) {
      logByModel[Model.name] = Log;
      Model.addHook("afterCreate", onCreate);
      Model.addHook("afterUpdate", onUpdate);
      Model.addHook("afterDestroy", onDelete);
      Model.addHook("beforeBulkCreate", (rows, options) => perRow(options));
      Model.addHook("beforeBulkUpdate", perRow);
      Model.addHook("beforeBulkDestroy", perRow);
    }
    await Log.sync(); // creates the table only if missing
  }
};

module.exports = { initAudit, auditContext, audited, logModels };