"use strict";

const { initializeApp, getApps, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");

const DEFAULT_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || process.env.GCP_PROJECT || "abdu-ride";
const DEFAULT_DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID ||
  "ai-studio-android-abduride-9ef2f2e5-a1eb-41cc-978a-a507b6a2b464";

function getAdminServices(options = {}) {
  const projectId = options.projectId || DEFAULT_PROJECT_ID;
  const databaseId = options.databaseId || DEFAULT_DATABASE_ID;
  const appName = options.appName || `abdu-ride-admin-${projectId}-${databaseId}`;

  let app = getApps().find((candidate) => candidate.name === appName);
  if (!app) {
    const appConfig = { projectId };
    // Use ADC in production; emulators automatically use FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST.
    if (!process.env.FIRESTORE_EMULATOR_HOST && !process.env.FIREBASE_AUTH_EMULATOR_HOST && process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      appConfig.credential = applicationDefault();
    }
    app = initializeApp(appConfig, appName);
  }

  return {
    app,
    auth: getAuth(app),
    db: getFirestore(app, databaseId),
    projectId,
    databaseId,
  };
}

module.exports = {
  DEFAULT_PROJECT_ID,
  DEFAULT_DATABASE_ID,
  getAdminServices,
};
