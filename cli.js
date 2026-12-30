"use strict";

const { getAdminServices } = require("./config");
const { AbduRideAdminService } = require("./adminService");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const { auth, db } = getAdminServices();
  const service = new AbduRideAdminService({ auth, db });

  if (command === "set-driver-approved") {
    if (args.approved !== "true" && args.approved !== "false") {
      throw new Error("Explicit --approved true|false is required.");
    }
    const approved = args.approved === "true";
    const result = await service.setDriverApproval({
      uid: args.uid,
      approved,
      adminActorId: args.admin || "cli-admin",
      note: args.note || "",
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "adjust-wallet") {
    const deltaAmount = Number(args.amount);
    if (!Number.isFinite(deltaAmount)) {
      throw new Error("Explicit numeric --amount is required.");
    }
    const result = await service.adjustWalletBalance({
      userId: args.uid,
      deltaAmount,
      reason: args.reason || "TOP_UP",
      idempotencyKey: args.key || `cli_${Date.now()}`,
      tripId: args.tripId || "",
      adminActorId: args.admin || "cli-admin",
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "settle-trip") {
    const result = await service.settleCompletedTripWallet({
      tripId: args.tripId,
      adminActorId: args.admin || "cli-admin",
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "delete-user") {
    const result = await service.deleteUserAccount({
      uid: args.uid,
      adminActorId: args.admin || "cli-admin",
      note: args.note || "Operator account deletion",
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.error(
    "Usage:\n" +
      "  node src/cli.js set-driver-approved --uid <UID> --approved true|false [--note ...]\n" +
      "  node src/cli.js adjust-wallet --uid <UID> --amount <NUM> --reason TOP_UP|ADMIN_ADJUSTMENT|REFUND --key <IDEMPOTENCY_KEY>\n" +
      "  node src/cli.js settle-trip --tripId <TRIP_ID>\n" +
      "  node src/cli.js delete-user --uid <UID> [--note ...]"
  );
  process.exitCode = 1;
}

main().catch((err) => {
  console.error("Admin CLI error:", err.message);
  process.exit(1);
});
