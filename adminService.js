"use strict";

const { FieldValue } = require("firebase-admin/firestore");

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_WALLET_BALANCE = 100000;
const ALLOWED_WALLET_REASONS = new Set([
  "TOP_UP",
  "TRIP_FARE_DEBIT",
  "DRIVER_PAYOUT",
  "REFUND",
  "ADMIN_ADJUSTMENT",
]);

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function assertValidId(value, label) {
  if (typeof value !== "string" || !VALID_ID_REGEX.test(value)) {
    throw httpError(400, `Invalid ${label}: must match ^[a-zA-Z0-9_-]{1,128}$`);
  }
}

function roundCents(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

class AbduRideAdminService {
  constructor({ auth, db }) {
    if (!auth) throw new Error("Firebase Admin Auth instance is required.");
    if (!db) throw new Error("Firebase Admin Firestore instance is required.");
    this.auth = auth;
    this.db = db;
  }

  /**
   * Grants or revokes the trusted `driverApproved` custom claim on a Firebase Auth user.
   * Clients must call `user.getIdToken(true)` after this runs to pick up the updated claim.
   */
  async setDriverApproval({ uid, approved, adminActorId = "system", note = "" }) {
    assertValidId(uid, "uid");
    if (typeof approved !== "boolean") {
      throw httpError(400, "approved must be a boolean.");
    }

    let userRecord;
    try {
      userRecord = await this.auth.getUser(uid);
    } catch (err) {
      throw httpError(404, `Firebase Auth user ${uid} not found.`);
    }

    const existingClaims = userRecord.customClaims || {};
    const previousDriverApproved = Boolean(existingClaims.driverApproved);
    const nextClaims = {
      ...existingClaims,
      driverApproved: approved,
    };

    await this.auth.setCustomUserClaims(uid, nextClaims);

    const auditRef = this.db.collection("adminAudit").doc("driverApprovals").collection("entries").doc();
    await auditRef.set({
      uid,
      previousDriverApproved,
      driverApproved: approved,
      adminActorId: String(adminActorId || "system").slice(0, 128),
      note: String(note || "").slice(0, 240),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      uid,
      previousDriverApproved,
      driverApproved: approved,
      claims: nextClaims,
      requiresTokenRefresh: true,
    };
  }

  /**
   * Atomically updates a user's walletBalance using an idempotency ledger document.
   * Client rules forbid modifying walletBalance directly; only Admin SDK writes are permitted.
   */
  async adjustWalletBalance({
    userId,
    deltaAmount,
    reason,
    idempotencyKey,
    tripId = "",
    adminActorId = "system",
  }) {
    assertValidId(userId, "userId");
    assertValidId(idempotencyKey, "idempotencyKey");
    if (tripId) {
      assertValidId(tripId, "tripId");
    }
    if (!ALLOWED_WALLET_REASONS.has(reason)) {
      throw httpError(400, `Unsupported wallet adjustment reason: ${reason}`);
    }
    if (typeof deltaAmount !== "number" || !Number.isFinite(deltaAmount) || deltaAmount === 0) {
      throw httpError(400, "deltaAmount must be a finite non-zero number.");
    }

    const delta = roundCents(deltaAmount);
    if (delta === 0) {
      throw httpError(400, "deltaAmount rounds to zero cents.");
    }
    const userRef = this.db.collection("users").doc(userId);
    const ledgerRef = userRef.collection("walletTransactions").doc(idempotencyKey);

    return this.db.runTransaction(async (tx) => {
      const existingLedger = await tx.get(ledgerRef);
      if (existingLedger.exists) {
        const data = existingLedger.data();
        return {
          idempotentReplay: true,
          userId,
          walletBalance: data.balanceAfter,
          deltaAmount: data.deltaAmount,
          reason: data.reason,
        };
      }

      const userSnap = await tx.get(userRef);
      if (!userSnap.exists) {
        throw httpError(404, `User profile users/${userId} does not exist.`);
      }

      const profile = userSnap.data();
      const currentBalance = typeof profile.walletBalance === "number" ? profile.walletBalance : 0;
      const nextBalance = roundCents(currentBalance + delta);

      if (nextBalance < 0) {
        throw httpError(409, `Insufficient wallet balance: current=${currentBalance}, delta=${delta}`);
      }
      if (nextBalance > MAX_WALLET_BALANCE) {
        throw httpError(400, `Wallet cap exceeded: nextBalance=${nextBalance} > ${MAX_WALLET_BALANCE}`);
      }

      tx.update(userRef, {
        walletBalance: nextBalance,
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.set(ledgerRef, {
        userId,
        deltaAmount: delta,
        balanceBefore: currentBalance,
        balanceAfter: nextBalance,
        reason,
        tripId: tripId || "",
        adminActorId: String(adminActorId || "system").slice(0, 128),
        createdAt: FieldValue.serverTimestamp(),
      });

      return {
        idempotentReplay: false,
        userId,
        walletBalance: nextBalance,
        deltaAmount: delta,
        reason,
      };
    });
  }

  /**
   * Trusted backend settlement for a COMPLETED trip.
   * Debits customer wallet if paymentMethod is "Abdu Wallet" and credits driver payout atomically.
   */
  async settleCompletedTripWallet({ tripId, adminActorId = "system" }) {
    assertValidId(tripId, "tripId");

    const tripRef = this.db.collection("trips").doc(tripId);
    const settlementRef = this.db.collection("walletSettlements").doc(tripId);

    return this.db.runTransaction(async (tx) => {
      const existingSettlement = await tx.get(settlementRef);
      if (existingSettlement.exists) {
        return {
          idempotentReplay: true,
          tripId,
          ...existingSettlement.data(),
        };
      }

      const tripSnap = await tx.get(tripRef);
      if (!tripSnap.exists) {
        throw httpError(404, `Trip trips/${tripId} does not exist.`);
      }
      const trip = tripSnap.data();
      if (trip.status !== "COMPLETED") {
        throw httpError(409, `Cannot settle trip ${tripId} in status ${trip.status}; must be COMPLETED.`);
      }

      assertValidId(trip.customerId, "trip.customerId");
      assertValidId(trip.driverId, "trip.driverId");
      if (trip.customerId === trip.driverId) {
        throw httpError(400, "Customer and driver cannot be the same account for wallet settlement.");
      }

      const totalAmount = roundCents((trip.fareAmount || 0) + (trip.tipAmount || 0));
      if (totalAmount < 0 || totalAmount > MAX_WALLET_BALANCE) {
        throw httpError(400, `Invalid trip settlement total: ${totalAmount}`);
      }

      const driverRef = this.db.collection("users").doc(trip.driverId);
      const driverSnap = await tx.get(driverRef);
      if (!driverSnap.exists) {
        throw httpError(404, `Driver profile users/${trip.driverId} does not exist.`);
      }

      const customerRef = this.db.collection("users").doc(trip.customerId);
      const isWalletPayment = trip.paymentMethod === "Abdu Wallet";

      if (isWalletPayment) {
        const customerSnap = await tx.get(customerRef);
        if (!customerSnap.exists) {
          throw httpError(404, `Customer profile users/${trip.customerId} does not exist.`);
        }
        const custBal = Number(customerSnap.data().walletBalance || 0);
        if (custBal < totalAmount) {
          throw httpError(
            409,
            `Insufficient customer Abdu Wallet balance (${custBal}) for trip total (${totalAmount}).`
          );
        }
        tx.update(customerRef, {
          walletBalance: roundCents(custBal - totalAmount),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      const driverBal = Number(driverSnap.data().walletBalance || 0);
      const driverNext = roundCents(driverBal + totalAmount);
      if (driverNext > MAX_WALLET_BALANCE) {
        throw httpError(400, `Driver wallet cap exceeded: ${driverNext}`);
      }
      tx.update(driverRef, {
        walletBalance: driverNext,
        updatedAt: FieldValue.serverTimestamp(),
      });

      const record = {
        tripId,
        customerId: trip.customerId,
        driverId: trip.driverId,
        paymentMethod: trip.paymentMethod,
        settledAmount: totalAmount,
        walletDebitedFromCustomer: isWalletPayment,
        adminActorId: String(adminActorId || "system").slice(0, 128),
        settledAt: FieldValue.serverTimestamp(),
      };
      tx.set(settlementRef, record);

      return {
        idempotentReplay: false,
        ...record,
      };
    });
  }

  /**
   * Deletes user profile, saved places, driver availability/live docs,
   * marks any pending deletion request as COMPLETED, logs an audit entry,
   * and deletes the Firebase Auth account. Blocks if an active trip is underway.
   */
  async deleteUserAccount({ uid, adminActorId = "system", note = "" }) {
    assertValidId(uid, "uid");

    const driverRef = this.db.collection("drivers").doc(uid);
    const driverSnap = await driverRef.get();
    if (driverSnap.exists) {
      const driverData = driverSnap.data() || {};
      const activeTripId = typeof driverData.activeTripId === "string" ? driverData.activeTripId : "";
      if (activeTripId) {
        const tripSnap = await this.db.collection("trips").doc(activeTripId).get();
        const status = tripSnap.exists ? tripSnap.data()?.status : "";
        if (status === "ACCEPTED" || status === "ARRIVED" || status === "IN_PROGRESS") {
          throw httpError(
            409,
            `Cannot delete account ${uid} while trip ${activeTripId} is in status ${status}.`
          );
        }
      }
    }

    const userRef = this.db.collection("users").doc(uid);
    const savedPlacesSnap = await userRef.collection("savedPlaces").get();
    for (const docSnap of savedPlacesSnap.docs || []) {
      await docSnap.ref.delete();
    }

    await driverRef.delete();
    await this.db.collection("driverAvailability").doc(uid).delete();
    await userRef.delete();

    const deletionReqRef = this.db.collection("accountDeletionRequests").doc(uid);
    const deletionReqSnap = await deletionReqRef.get();
    if (deletionReqSnap.exists) {
      await deletionReqRef.set(
        {
          ...(deletionReqSnap.data() || {}),
          status: "COMPLETED",
          completedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    await this.db.collection("adminAudit").doc("accountDeletions").collection("entries").doc().set({
      uid,
      adminActorId: String(adminActorId || "system").slice(0, 128),
      note: String(note || "").slice(0, 240),
      deletedAt: FieldValue.serverTimestamp(),
    });

    let authDeleted = false;
    try {
      await this.auth.getUser(uid);
      await this.auth.deleteUser(uid);
      authDeleted = true;
    } catch (_) {
      authDeleted = false;
    }

    return {
      uid,
      deleted: true,
      authDeleted,
    };
  }
}

module.exports = {
  AbduRideAdminService,
  ALLOWED_WALLET_REASONS,
  MAX_WALLET_BALANCE,
};
