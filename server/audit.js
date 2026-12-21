const { AsyncLocalStorage } = require("async_hooks");
const db = require("./models");
const logModels = require("./auditModels");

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

const save = (action, row, options, oldData, newData) => {
  const req = context.getStore();
  return logByModel[row.constructor.name].create({
    record_id: String(row.get(row.constructor.primaryKeyAttribute)),
    pr_id: row.get("pr_id") ?? null,
    action,
    old_data: hide(oldData),
    new_data: hide(newData),
    changed_by: req?.user?.id ?? null,
    api: req ? `${req.method} ${req.originalUrl}` : null,
  }, { transaction: options.transaction });
};

const onCreate = (row, options) =>
  save("CREATE", row, options, null, row.get({ plain: true }));

const onUpdate = (row, options) => {
  const oldData = {};
  const newData = {};
  for (const key of row.changed() || []) {
    if (/(created|updated)_(at|by)$/.test(key)) continue;
    const before = row.previous(key);
    const after = row.get(key);
    if (String(before ?? "") === String(after ?? "")) continue;
    oldData[key] = before ?? null;
    newData[key] = after ?? null;
  }
  const fields = Object.keys(newData);
  if (!fields.length) return;

  // is_active, or_is_active, pr_is_active...
  const activeField = fields.find((f) => f.endsWith("is_active"));
  const action = !activeField ? "UPDATE" : newData[activeField] ? "ACTIVE" : "INACTIVE";
  return save(action, row, options, oldData, newData);
};

const onDelete = (row, options) =>
  save("DELETE", row, options, row.get({ plain: true }), null);

// makes destroy({ where }) and Model.update() log each row too
const perRow = (options) => { options.individualHooks = true; };

// call once at startup
const initAudit = async () => {
  for (const [name, Log] of Object.entries(logModels)) {
    const Model = db[name];
    logByModel[Model.name] = Log;
    Model.addHook("afterCreate", onCreate);
    Model.addHook("afterUpdate", onUpdate);
    Model.addHook("afterDestroy", onDelete);
    Model.addHook("beforeBulkCreate", (rows, options) => perRow(options));
    Model.addHook("beforeBulkUpdate", perRow);
    Model.addHook("beforeBulkDestroy", perRow);
    await Log.sync(); // creates the table only if missing
  }
};

module.exports = { initAudit, auditContext, logModels };