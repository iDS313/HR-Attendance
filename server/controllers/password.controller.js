const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { logModels } = require("../auditModels");
const { AuditLog } = require("../auditModels");
const { db } = require("../db/SequelizeDB");
const sendEmail = require("../utils/mailer");

// ======================================================
// Generate 6 digit OTP
// ======================================================
const generateOTP = () => {
  return crypto.randomInt(100000, 1000000).toString();
};
const otpAttempts = new Map();
const insertPasswordAuditLog = async ({
  pr_id,
  lg_id,
  action,
  api,
  created_by,
}) => {
  try {
    await logModels.Login.create({
      record_id: String(lg_id),
      pr_id,
      action,
      old_data: { password_status: "EXISTING" },
      new_data: { password_status: "UPDATED" },
      changed_by: created_by,
      changed_at: new Date(),
      api,
    });
  } catch (error) {
    console.error("Password audit log error:", error);
  }
};
// ======================================================
// SEND PASSWORD RESET OTP
//
// POST /forgot-password
//
// Body:
// {
//   "email": "john.doe@example.com"
// }
// ======================================================
const sendPasswordResetOtp = async (req, res) => {
  try {
    const { email } = req.body;

    // --------------------------------------------------
    // Validate email
    // --------------------------------------------------
    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // --------------------------------------------------
    // Find account
    //
    // organizations.pr_id -> personal.pr_id
    // --------------------------------------------------
    const result = await db.query(
      `
      SELECT
        o.or_id,
        o.pr_id,
        o.or_official_email,
        o.or_organization_name,

        p.pr_first_name,
        p.pr_last_name

      FROM organizations o

      INNER JOIN personal p
        ON p.pr_id = o.pr_id

      WHERE LOWER(o.or_official_email) = $1

      LIMIT 1
      `,
      [normalizedEmail],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No account found with this email",
      });
    }

    const organization = result.rows[0];

    // --------------------------------------------------
    // Create full name
    // --------------------------------------------------
    const fullName = [organization.pr_first_name, organization.pr_last_name]
      .filter(Boolean)
      .join(" ")
      .trim();

    // Fallback if name is not available
    const userName = fullName || "User";

    // --------------------------------------------------
    // Check login account
    //
    // login.pr_id = organizations.pr_id
    // --------------------------------------------------
    const loginResult = await db.query(
      `
      SELECT
        lg_id,
        pr_id
      FROM login
      WHERE pr_id = $1
      LIMIT 1
      `,
      [organization.pr_id],
    );

    if (loginResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Login account not found",
      });
    }

    // --------------------------------------------------
    // Generate OTP
    // --------------------------------------------------
    const otp = generateOTP();

    // --------------------------------------------------
    // Hash OTP
    // --------------------------------------------------
    const otpHash = await bcrypt.hash(otp, 10);

    // --------------------------------------------------
    // OTP expires after 10 minutes
    // --------------------------------------------------
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    // --------------------------------------------------
    // Insert / update resetpassword
    //
    // pr_id is UNIQUE
    // --------------------------------------------------
    await db.query(
      `
      INSERT INTO resetpassword
      (
        pr_id,
        rp_otp_hash,
        rp_otp_expires_at,
        rp_created_at,
        rp_updated_at
      )
      VALUES ($1, $2, $3, NOW(), NOW())

      ON CONFLICT (pr_id)
      DO UPDATE SET
        rp_otp_hash = EXCLUDED.rp_otp_hash,
        rp_otp_expires_at = EXCLUDED.rp_otp_expires_at,
        rp_updated_at = NOW()
      `,
      [organization.pr_id, otpHash, expiresAt],
    );

    // --------------------------------------------------
    // Send OTP email
    // --------------------------------------------------
    await sendEmail(
      organization.or_official_email,
      "Password Reset OTP - iDiligence Solution",
      "password_reset_otp",
      {
        name: userName,
        otp,
      },
    );

    // --------------------------------------------------
    // Success response
    // --------------------------------------------------
    return res.status(200).json({
      success: true,
      message: "OTP has been sent to your registered email",
    });
  } catch (error) {
    console.error("sendPasswordResetOtp error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to send password reset OTP",
    });
  }
};

// ======================================================
// RESET PASSWORD
//
// POST /reset-password
//
// Body:
// {
//   "email": "john.doe@example.com",
//   "otp": "123456",
//   "newPassword": "NewPassword@123"
// }
// ======================================================
const resetPassword = async (req, res) => {
  const fail = (status, message) =>
    res.status(status).json({ success: false, message });

  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const otp = String(req.body.otp || "").trim();
    const newPassword = String(req.body.newPassword || "");

    if (!email || !otp || !newPassword) {
      return fail(400, "Email, OTP and new password are required");
    }
    if (newPassword.length < 8) {
      return fail(400, "Password must be at least 8 characters");
    }

    const result = await db.query(
      `SELECT o.pr_id, o.or_official_email, p.pr_first_name, p.pr_last_name,
              r.rp_otp_hash, r.rp_otp_expires_at
         FROM organizations o
         INNER JOIN personal p      ON p.pr_id = o.pr_id
         INNER JOIN resetpassword r ON r.pr_id = o.pr_id
         INNER JOIN login l         ON l.pr_id = o.pr_id
        WHERE LOWER(o.or_official_email) = $1
        LIMIT 1`,
      [email],
    );
    if (result.rows.length === 0) {
      return fail(404, "No password reset request found for this email");
    }

    const user = result.rows[0];
    const deleteOtp = () =>
      db.query(`DELETE FROM resetpassword WHERE pr_id = $1`, [user.pr_id]);

    if (!user.rp_otp_hash || !user.rp_otp_expires_at) {
      return fail(400, "OTP not found. Please request a new OTP");
    }
    if (new Date() > new Date(user.rp_otp_expires_at)) {
      await deleteOtp();
      otpAttempts.delete(user.pr_id);
      return fail(400, "OTP has expired. Please request a new OTP");
    }

    // max 5 tries
    const attempts = (otpAttempts.get(user.pr_id) || 0) + 1;
    otpAttempts.set(user.pr_id, attempts);

    if (attempts > 5) {
      await deleteOtp();
      otpAttempts.delete(user.pr_id);
      return fail(429, "Too many wrong attempts. Please request a new OTP");
    }
    if (!(await bcrypt.compare(otp, user.rp_otp_hash))) {
      return fail(400, "Invalid OTP");
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    const updated = await db.query(
      `UPDATE login SET lg_password = $1, lg_updated_at = NOW()
        WHERE pr_id = $2 RETURNING lg_id`,
      [hashedPassword, user.pr_id],
    );
    if (updated.rowCount === 0) {
      return fail(404, "Unable to update password");
    }

    await deleteOtp();
    otpAttempts.delete(user.pr_id);

    // Audit log: a log failure must not fail the reset
    try {
      await AuditLog.create({
        status: "Updated",
        profile: "Password",
        change_of_emp: user.pr_id,
        change_by_emp: user.pr_id,
      });
    } catch (auditError) {
      console.error("Password audit log error:", auditError);
    }

    // Email: a mail failure must not fail the reset
    try {
      await sendEmail(
        user.or_official_email,
        "Password Reset Successful - iDiligence Solution",
        "password_reset_success",
        {
          name:
            [user.pr_first_name, user.pr_last_name].filter(Boolean).join(" ").trim() || "User",
          email: user.or_official_email,
          resetTime: new Date().toLocaleString("en-IN", {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone: "Asia/Kolkata",
          }),
        },
      );
    } catch (emailError) {
      console.error("Password reset success email error:", emailError);
    }

    return res.status(200).json({ success: true, message: "Password reset successfully" });
  } catch (error) {
    console.error("resetPassword error:", error);
    return fail(500, "Failed to reset password");
  }
};
// ======================================================
// CHANGE PASSWORD
//
// POST /change-password
//
// Requires authMiddleware
//
// Body:
// {
//   "newPassword": "NewPassword@123"
// }
//
// No old password required.
// ======================================================
const changeMyPassword = async (req, res) => {
  const fail = (status, message) =>
    res.status(status).json({ success: false, message });

  try {
    const changedBy = req.user?.id;
    const employeeId = Number(req.body.pr_id);
    const newPassword = String(req.body.newPassword || "");

    if (!changedBy) return fail(401, "User ID not found in authentication token");
    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      return fail(400, "Valid pr_id is required");
    }
    if (newPassword.length < 8) {
      return fail(400, "New password must be at least 8 characters long");
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    const updated = await db.query(
      `UPDATE login SET lg_password = $1, lg_updated_at = NOW()
        WHERE pr_id = $2 RETURNING lg_id`,
      [hashedPassword, employeeId],
    );
    if (updated.rowCount === 0) return fail(404, "Login account not found");

    try {
      await AuditLog.create({
        status: "Updated",
        profile: "Password",
        change_of_emp: employeeId,
        change_by_emp: changedBy,
      });
    } catch (auditError) {
      console.error("Password audit log error:", auditError);
    }

    return res.status(200).json({ success: true, message: "Password changed successfully" });
  } catch (error) {
    console.error("changeMyPassword error:", error);
    return fail(500, "Something went wrong while changing password");
  }
};

// ======================================================
// EXPORTS
// ======================================================
module.exports = {
  sendPasswordResetOtp,
  resetPassword,
  changeMyPassword,
};
