"use strict";

const { AbduRideAdminService } = require("./adminService");

/**
 * Verifies a Firebase ID token from `Authorization: Bearer <idToken>` and asserts `token.admin === true`
 * before delegating driver approval or wallet updates to `AbduRideAdminService`.
 */
async function authenticateUserRequest(authHeader, auth) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    const err = new Error("Missing Bearer Firebase ID token.");
    err.statusCode = 401;
    throw err;
  }
  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) {
    const err = new Error("Empty Bearer Firebase ID token.");
    err.statusCode = 401;
    throw err;
  }
  try {
    return await auth.verifyIdToken(token, true);
  } catch (_) {
    const err = new Error("Invalid or expired Firebase ID token.");
    err.statusCode = 401;
    throw err;
  }
}

async function authenticateAdminRequest(authHeader, auth) {
  const decoded = await authenticateUserRequest(authHeader, auth);
  if (decoded?.admin !== true) {
    const err = new Error("Forbidden: caller lacks trusted admin custom claim.");
    err.statusCode = 403;
    throw err;
  }
  return decoded;
}

function sendSafeError(res, err) {
  const status = err.statusCode || 500;
  const message = status >= 500 ? "Internal admin service error." : err.message;
  res.status(status).json({ error: message });
}

function createAdminHandlers({ auth, db }) {
  const service = new AbduRideAdminService({ auth, db });

  return {
    async approveDriverHandler(req, res) {
      try {
        const caller = await authenticateAdminRequest(req.headers?.authorization, auth);
        const { uid, approved, note } = req.body || {};
        if (typeof approved !== "boolean") {
          const err = new Error("approved must be an explicit boolean.");
          err.statusCode = 400;
          throw err;
        }
        const result = await service.setDriverApproval({
          uid,
          approved,
          adminActorId: caller.uid,
          note: note || "",
        });
        res.status(200).json(result);
      } catch (err) {
        sendSafeError(res, err);
      }
    },

    async adjustWalletHandler(req, res) {
      try {
        const caller = await authenticateAdminRequest(req.headers?.authorization, auth);
        const { userId, deltaAmount, reason, idempotencyKey, tripId } = req.body || {};
        if (typeof deltaAmount !== "number" || !Number.isFinite(deltaAmount)) {
          const err = new Error("deltaAmount must be a finite JSON number.");
          err.statusCode = 400;
          throw err;
        }
        const result = await service.adjustWalletBalance({
          userId,
          deltaAmount,
          reason,
          idempotencyKey,
          tripId: tripId || "",
          adminActorId: caller.uid,
        });
        res.status(200).json(result);
      } catch (err) {
        sendSafeError(res, err);
      }
    },

    async settleTripHandler(req, res) {
      try {
        const caller = await authenticateAdminRequest(req.headers?.authorization, auth);
        const { tripId } = req.body || {};
        const result = await service.settleCompletedTripWallet({
          tripId,
          adminActorId: caller.uid,
        });
        res.status(200).json(result);
      } catch (err) {
        sendSafeError(res, err);
      }
    },

    async deleteSelfAccountHandler(req, res) {
      try {
        const caller = await authenticateUserRequest(req.headers?.authorization, auth);
        const { reason } = req.body || {};
        const result = await service.deleteUserAccount({
          uid: caller.uid,
          adminActorId: caller.uid,
          note: typeof reason === "string" ? reason : "Self-service account deletion",
        });
        res.status(200).json(result);
      } catch (err) {
        sendSafeError(res, err);
      }
    },
  };
}

module.exports = {
  authenticateUserRequest,
  authenticateAdminRequest,
  createAdminHandlers,
};
