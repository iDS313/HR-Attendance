const IST_OFFSET_MINUTES = 5 * 60 + 30;
const ISO_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/i;

const toIstTimestamp = (value) => {
  const date =
    value instanceof Date
      ? value
      : (() => {
          const match =
            typeof value === "string" ? ISO_TIMESTAMP.exec(value) : null;
          if (!match) return null;

          const timezone = match[3] || "Z";
          const normalizedTimezone = timezone.includes(":")
            ? timezone
            : timezone.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
          const timestamp = `${match[1]}T${match[2]}${normalizedTimezone}`;
          const parsed = new Date(timestamp);
          return Number.isNaN(parsed.getTime()) ? null : parsed;
        })();

  if (!date || Number.isNaN(date.getTime())) return value;

  return new Date(
    date.getTime() + IST_OFFSET_MINUTES * 60 * 1000
  )
    .toISOString()
    .replace(/Z$/, "+05:30");
};

const serializeIstTimestamps = (value) => {
  if (value instanceof Date) return toIstTimestamp(value);
  if (typeof value === "string") return toIstTimestamp(value);
  if (Array.isArray(value)) return value.map(serializeIstTimestamps);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key,
        serializeIstTimestamps(nestedValue),
      ])
    );
  }
  return value;
};

const withIstApiResponses = (controller) => {
  for (const [name, handler] of Object.entries(controller)) {
    controller[name] = (req, res, next) => {
      const sendJson = res.json.bind(res);
      res.json = (body) => sendJson(serializeIstTimestamps(body));
      return handler(req, res, next);
    };
  }

  return controller;
};

module.exports = {
  serializeIstTimestamps,
  withIstApiResponses,
};
