/* On-Call server code (Cloud Functions for Firebase, 2nd gen).
   Deployed by .github/workflows/deploy-firebase.yml. */
const {setGlobalOptions} = require("firebase-functions/v2");
const {onRequest} = require("firebase-functions/v2/https");

// One region, and a hard cap on instances so a bug can never run up the bill.
setGlobalOptions({region: "us-central1", maxInstances: 5});

// Health check: proves the deploy pipeline works.
exports.ping = onRequest((req, res) => {
  res.set("Cache-Control", "no-store");
  res.send("On-Call server is up " + new Date().toISOString());
});
