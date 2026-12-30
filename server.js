"use strict";

const http = require("node:http");
const { getAdminServices } = require("./config");
const { createAdminHandlers } = require("./httpHandlers");

const MAX_BODY_BYTES = 32 * 1024;
const PORT = Number(process.env.PORT || 8080);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error("Request payload too large.");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (_) {
        const err = new Error("Invalid JSON body.");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function createResponseAdapter(res) {
  return {
    status(code) {
      res.statusCode = code;
      return this;
    },
    json(payload) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(payload));
    },
  };
}

function createServer({ auth, db }) {
  const handlers = createAdminHandlers({ auth, db });
  const routes = new Map([
    ["/approveDriver", handlers.approveDriverHandler],
    ["/adjustWallet", handlers.adjustWalletHandler],
    ["/settleTrip", handlers.settleTripHandler],
    ["/deleteAccount", handlers.deleteSelfAccountHandler],
  ]);

  return http.createServer(async (req, res) => {
    const adapter = createResponseAdapter(res);
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/health") {
      adapter.status(200).json({ ok: true });
      return;
    }

    const handler = req.method === "POST" ? routes.get(urlPath) : undefined;
    if (!handler) {
      adapter.status(404).json({ error: "Not found." });
      return;
    }

    try {
      req.body = await readJsonBody(req);
      await handler(req, adapter);
    } catch (err) {
      const code = err.statusCode || 400;
      adapter.status(code).json({ error: code >= 500 ? "Internal admin service error." : err.message });
    }
  });
}

if (require.main === module) {
  const services = getAdminServices();
  const server = createServer(services);
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Abdu Ride Admin backend listening on port ${PORT}`);
  });
}

module.exports = { createServer };
