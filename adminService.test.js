"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { AbduRideAdminService } = require("../src/adminService");
const { createAdminHandlers } = require("../src/httpHandlers");

function createFakeBackend({ initialUsers = {}, initialTrips = {} } = {}) {
  const userClaims = new Map();
  const docs = new Map();

  for (const [uid, data] of Object.entries(initialUsers)) {
    docs.set(`users/${uid}`, { ...data });
    userClaims.set(uid, {});
  }
  for (const [tripId, data] of Object.entries(initialTrips)) {
    docs.set(`trips/${tripId}`, { ...data });
  }

  function docRef(path) {
    return {
      path,
      id: path.split("/").pop(),
      collection(sub) {
        return {
          doc(id = `auto_${docs.size + 1}`) {
            return docRef(`${path}/${sub}/${id}`);
          },
          async get() {
            const prefix = `${path}/${sub}/`;
            const matched = [...docs.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([k, v]) => ({
                id: k.split("/").pop(),
                ref: docRef(k),
                data: () => ({ ...v }),
              }));
            return { docs: matched };
          },
        };
      },
      async set(data, options) {
        if (options && options.merge && docs.has(path)) {
          docs.set(path, { ...docs.get(path), ...data });
        } else {
          docs.set(path, { ...data });
        }
      },
      async delete() {
        docs.delete(path);
      },
      async get() {
        return {
          exists: docs.has(path),
          data: () => (docs.has(path) ? { ...docs.get(path) } : undefined),
        };
      },
    };
  }

  const db = {
    collection(name) {
      return {
        doc(id = `auto_${docs.size + 1}`) {
          return docRef(`${name}/${id}`);
        },
        async get() {
          const prefix = `${name}/`;
          const matched = [...docs.entries()]
            .filter(([k]) => k.startsWith(prefix) && k.split("/").length === 2)
            .map(([k, v]) => ({
              id: k.split("/").pop(),
              ref: docRef(k),
              data: () => ({ ...v }),
            }));
          return { docs: matched };
        },
      };
    },
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        async get(ref) {
          return ref.get();
        },
        update(ref, patch) {
          staged.push({ op: "update", ref, patch });
        },
        set(ref, data) {
          staged.push({ op: "set", ref, data });
        },
      };
      const result = await fn(tx);
      for (const item of staged) {
        if (item.op === "update") {
          const prev = docs.get(item.ref.path) || {};
          docs.set(item.ref.path, { ...prev, ...item.patch });
        } else {
          docs.set(item.ref.path, { ...item.data });
        }
      }
      return result;
    },
  };

  const auth = {
    async getUser(uid) {
      if (!userClaims.has(uid)) {
        throw new Error(`No user ${uid}`);
      }
      return { uid, customClaims: { ...userClaims.get(uid) } };
    },
    async setCustomUserClaims(uid, claims) {
      userClaims.set(uid, { ...claims });
    },
    async deleteUser(uid) {
      userClaims.delete(uid);
    },
    async verifyIdToken(token) {
      if (token === "valid-admin-jwt") return { uid: "ops_admin_1", admin: true };
      if (token === "non-admin-jwt") return { uid: "alice_123", admin: false };
      throw new Error("Invalid token");
    },
  };

  return { auth, db, docs, userClaims };
}

test("setDriverApproval preserves existing claims and grants/revokes driverApproved", async () => {
  const { auth, db, docs, userClaims } = createFakeBackend({
    initialUsers: { drv_1: { userId: "drv_1", walletBalance: 0 } },
  });
  userClaims.set("drv_1", { tier: "gold" });

  const svc = new AbduRideAdminService({ auth, db });
  const granted = await svc.setDriverApproval({
    uid: "drv_1",
    approved: true,
    adminActorId: "ops_1",
    note: "License verified in Logiya",
  });

  assert.equal(granted.driverApproved, true);
  assert.equal(granted.requiresTokenRefresh, true);
  assert.deepEqual(userClaims.get("drv_1"), { tier: "gold", driverApproved: true });

  const auditEntries = [...docs.keys()].filter((k) => k.startsWith("adminAudit/driverApprovals/entries/"));
  assert.equal(auditEntries.length, 1);
  assert.equal(docs.get(auditEntries[0]).previousDriverApproved, false);

  const revoked = await svc.setDriverApproval({
    uid: "drv_1",
    approved: false,
    adminActorId: "ops_1",
  });
  assert.equal(revoked.previousDriverApproved, true);
  assert.equal(revoked.driverApproved, false);
  assert.deepEqual(userClaims.get("drv_1"), { tier: "gold", driverApproved: false });

  await assert.rejects(
    svc.setDriverApproval({ uid: "missing_uid", approved: true }),
    (err) => err.statusCode === 404
  );
});

test("adjustWalletBalance updates balance atomically with idempotency, cap, and overdraft protection", async () => {
  const { auth, db, docs } = createFakeBackend({
    initialUsers: { alice_123: { userId: "alice_123", walletBalance: 0 } },
  });
  const svc = new AbduRideAdminService({ auth, db });

  const topup = await svc.adjustWalletBalance({
    userId: "alice_123",
    deltaAmount: 25.0,
    reason: "TOP_UP",
    idempotencyKey: "topup_001",
    adminActorId: "ops_1",
  });
  assert.equal(topup.idempotentReplay, false);
  assert.equal(topup.walletBalance, 25.0);
  assert.equal(docs.get("users/alice_123").walletBalance, 25.0);

  // Replaying same idempotency key does NOT double-credit
  const replay = await svc.adjustWalletBalance({
    userId: "alice_123",
    deltaAmount: 25.0,
    reason: "TOP_UP",
    idempotencyKey: "topup_001",
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(docs.get("users/alice_123").walletBalance, 25.0);

  // Overdraft rejected (409)
  await assert.rejects(
    svc.adjustWalletBalance({
      userId: "alice_123",
      deltaAmount: -30.0,
      reason: "TRIP_FARE_DEBIT",
      idempotencyKey: "debit_over",
    }),
    (err) => err.statusCode === 409 && /Insufficient wallet balance/.test(err.message)
  );
  assert.equal(docs.get("users/alice_123").walletBalance, 25.0);

  // Wallet cap overflow rejected (400)
  await assert.rejects(
    svc.adjustWalletBalance({
      userId: "alice_123",
      deltaAmount: 100000,
      reason: "ADMIN_ADJUSTMENT",
      idempotencyKey: "cap_overflow",
    }),
    (err) => err.statusCode === 400 && /Wallet cap exceeded/.test(err.message)
  );

  // Sub-cent amount rounding to 0 rejected (400)
  await assert.rejects(
    svc.adjustWalletBalance({
      userId: "alice_123",
      deltaAmount: 0.001,
      reason: "ADMIN_ADJUSTMENT",
      idempotencyKey: "zero_cent",
    }),
    (err) => err.statusCode === 400
  );
});

test("settleCompletedTripWallet transfers Abdu Wallet fare + tip once and rejects self-dealing", async () => {
  const { auth, db, docs } = createFakeBackend({
    initialUsers: {
      cust_1: { userId: "cust_1", walletBalance: 40.0 },
      drv_1: { userId: "drv_1", walletBalance: 10.0 },
    },
    initialTrips: {
      trip_9: {
        customerId: "cust_1",
        driverId: "drv_1",
        fareAmount: 12.5,
        tipAmount: 2.5,
        paymentMethod: "Abdu Wallet",
        status: "COMPLETED",
      },
      trip_self: {
        customerId: "cust_1",
        driverId: "cust_1",
        fareAmount: 10.0,
        tipAmount: 0.0,
        paymentMethod: "Abdu Wallet",
        status: "COMPLETED",
      },
    },
  });
  const svc = new AbduRideAdminService({ auth, db });

  const first = await svc.settleCompletedTripWallet({ tripId: "trip_9" });
  assert.equal(first.idempotentReplay, false);
  assert.equal(docs.get("users/cust_1").walletBalance, 25.0);
  assert.equal(docs.get("users/drv_1").walletBalance, 25.0);

  const second = await svc.settleCompletedTripWallet({ tripId: "trip_9" });
  assert.equal(second.idempotentReplay, true);
  assert.equal(docs.get("users/cust_1").walletBalance, 25.0);
  assert.equal(docs.get("users/drv_1").walletBalance, 25.0);

  await assert.rejects(
    svc.settleCompletedTripWallet({ tripId: "trip_self" }),
    (err) => err.statusCode === 400 && /cannot be the same account/.test(err.message)
  );
});

test("HTTP handlers reject unauthenticated, non-admin, and type-coerced requests safely", async () => {
  const { auth, db, docs, userClaims } = createFakeBackend({
    initialUsers: { drv_2: { userId: "drv_2", walletBalance: 10 } },
  });
  const handlers = createAdminHandlers({ auth, db });

  const makeRes = () => {
    const out = { statusCode: 0, body: null };
    return {
      status(code) {
        out.statusCode = code;
        return this;
      },
      json(data) {
        out.body = data;
        return out;
      },
      out,
    };
  };

  // Invalid token -> 401
  const badTokenRes = makeRes();
  await handlers.approveDriverHandler(
    { headers: { authorization: "Bearer expired-token" }, body: { uid: "drv_2", approved: true } },
    badTokenRes
  );
  assert.equal(badTokenRes.out.statusCode, 401);

  // Non-admin JWT -> 403
  const deniedRes = makeRes();
  await handlers.approveDriverHandler(
    { headers: { authorization: "Bearer non-admin-jwt" }, body: { uid: "drv_2", approved: true } },
    deniedRes
  );
  assert.equal(deniedRes.out.statusCode, 403);
  assert.equal(userClaims.get("drv_2").driverApproved, undefined);

  // String "false" for approved must NOT coerce to boolean true -> 400
  const coercedBoolRes = makeRes();
  await handlers.approveDriverHandler(
    { headers: { authorization: "Bearer valid-admin-jwt" }, body: { uid: "drv_2", approved: "false" } },
    coercedBoolRes
  );
  assert.equal(coercedBoolRes.out.statusCode, 400);
  assert.equal(userClaims.get("drv_2").driverApproved, undefined);

  // Non-numeric deltaAmount -> 400
  const coercedNumRes = makeRes();
  await handlers.adjustWalletHandler(
    {
      headers: { authorization: "Bearer valid-admin-jwt" },
      body: { userId: "drv_2", deltaAmount: "50", reason: "TOP_UP", idempotencyKey: "k_bad" },
    },
    coercedNumRes
  );
  assert.equal(coercedNumRes.out.statusCode, 400);
  assert.equal(docs.get("users/drv_2").walletBalance, 10);

  // Valid admin request succeeds -> 200
  const okRes = makeRes();
  await handlers.approveDriverHandler(
    { headers: { authorization: "Bearer valid-admin-jwt" }, body: { uid: "drv_2", approved: true } },
    okRes
  );
  assert.equal(okRes.out.statusCode, 200);
  assert.equal(userClaims.get("drv_2").driverApproved, true);
});

test("deleteUserAccount blocks deletion during active trips and supports self-service deletion when idle", async () => {
  const { auth, db, docs, userClaims } = createFakeBackend({
    initialUsers: {
      alice_123: { userId: "alice_123", walletBalance: 0 },
      drv_busy: { userId: "drv_busy", walletBalance: 20 },
    },
    initialTrips: {
      trip_active: {
        customerId: "alice_123",
        driverId: "drv_busy",
        status: "IN_PROGRESS",
      },
    },
  });
  docs.set("users/alice_123/savedPlaces/logiya_bus_station", { name: "Logiya Bus Station" });
  docs.set("accountDeletionRequests/alice_123", { userId: "alice_123", status: "PENDING" });
  docs.set("drivers/drv_busy", { driverId: "drv_busy", activeTripId: "trip_active" });

  const svc = new AbduRideAdminService({ auth, db });
  const handlers = createAdminHandlers({ auth, db });

  // Active driver deletion blocked with 409
  await assert.rejects(
    svc.deleteUserAccount({ uid: "drv_busy" }),
    (err) => err.statusCode === 409
  );

  const makeRes = () => {
    const out = { statusCode: 0, body: null };
    return {
      status(code) {
        out.statusCode = code;
        return this;
      },
      json(data) {
        out.body = data;
        return out;
      },
      out,
    };
  };

  // Non-admin user CAN delete their own idle account via self-service endpoint
  const selfDeleteRes = makeRes();
  await handlers.deleteSelfAccountHandler(
    { headers: { authorization: "Bearer non-admin-jwt" }, body: { reason: "No longer needed" } },
    selfDeleteRes
  );
  assert.equal(selfDeleteRes.out.statusCode, 200);
  assert.equal(selfDeleteRes.out.body.deleted, true);
  assert.equal(selfDeleteRes.out.body.authDeleted, true);
  assert.equal(docs.has("users/alice_123"), false);
  assert.equal(docs.has("users/alice_123/savedPlaces/logiya_bus_station"), false);
  assert.equal(docs.get("accountDeletionRequests/alice_123").status, "COMPLETED");
  assert.equal(userClaims.has("alice_123"), false);
});
