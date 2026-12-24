// Generic role-based middleware
const authorizeRole = (role) => {
  return (req, res, next) => {
    if (!req.user || req.user.role !== role) {
      return res.status(403).json({ message: "Access denied" });
    }
    next();
  };
};

const isAdmin = (req, res, next) => {

  // console.log("req.user",req.user);
  if (!req.user || !req.user.role.includes("HR-ADMIN")) {
    return res.status(403).json({ message: "Access denied. Admin only." });
  }
  next();
};

const isAuditAdmin = (req, res, next) => {
  const roles = Array.isArray(req.user?.role)
    ? req.user.role
    : [req.user?.role];
  const allowedRoles = new Set([
    "HR-ADMIN",
    "ADMIN",
    "ADMIN-MANAGEMENT",
    "SUPER-ADMIN",
  ]);

  if (
    !roles.some((role) =>
      allowedRoles.has(String(role ?? "").trim().toUpperCase()),
    )
  ) {
    return res.status(403).json({ message: "Access denied. Admin only." });
  }

  next();
};

module.exports = {
  authorizeRole,
  isAdmin,
  isAuditAdmin,
};
