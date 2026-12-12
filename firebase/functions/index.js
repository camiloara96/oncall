/* On-Call server code (Cloud Functions for Firebase, 2nd gen).
   Deployed by .github/workflows/deploy-firebase.yml on every change to firebase/. */
const {setGlobalOptions} = require("firebase-functions/v2");
const {onRequest} = require("firebase-functions/v2/https");
const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {defineSecret} = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");

admin.initializeApp();
const db = admin.firestore();

// One region, and a hard cap on instances so a bug can never run up the bill.
setGlobalOptions({region: "us-central1", maxInstances: 5});

const DOMAIN = "allfloridamechanical.com";
const SENDER = "afm.oncall@gmail.com";
const APPROVED = ["admin", "manager", "supervisor", "office", "tech"];
const MAX_PER_HOUR = 60;          // emails one person's app can send in an hour
const MAX_RECIPIENTS = 60;
const SMTP_PASSWORD = defineSecret("SMTP_PASSWORD"); // the Gmail app password, copied from the old email extension

// Health check.
exports.ping = onRequest((req, res) => {
  res.set("Cache-Control", "no-store");
  res.send("On-Call server is up " + new Date().toISOString());
});

let transport = null;
function mailer() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: "smtp.gmail.com", port: 465, secure: true,
      auth: {user: SENDER, pass: SMTP_PASSWORD.value().replace(/\s+/g, "")},
    });
  }
  return transport;
}

const clean = (s, max) => String(s == null ? "" : s).replace(/[\r\n]+/g, " ").slice(0, max);
const addr = (s) => String(s || "").trim().toLowerCase();

// Counts this person's emails this hour; false once over the limit.
async function underLimit(uid) {
  const hour = new Date().toISOString().slice(0, 13);
  const ref = db.doc("mailcount/" + uid);
  return db.runTransaction(async (t) => {
    const d = (await t.get(ref)).data() || {};
    const n = d.hour === hour ? (d.n || 0) : 0;
    if (n >= MAX_PER_HOUR) return false;
    t.set(ref, {hour, n: n + 1});
    return true;
  });
}

// Which of these addresses belong to people with accounts.
async function knownAddresses(list) {
  const found = new Set();
  for (let i = 0; i < list.length; i += 30) {
    const snap = await db.collection("users").where("email", "in", list.slice(i, i + 30)).get();
    snap.forEach((d) => found.add(addr(d.get("email"))));
  }
  return found;
}

/* Sends one email the app queued in outbox/{id}, after checking:
   - the person who queued it is approved,
   - every recipient is an @allfloridamechanical.com address that has an account,
   - they haven't sent more than MAX_PER_HOUR this hour. */
exports.sendMail = onDocumentCreated(
  {document: "outbox/{id}", secrets: [SMTP_PASSWORD], retry: false, timeoutSeconds: 60},
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const m = snap.data() || {};
    const done = (state, why) => snap.ref.update({state, why: why || "", doneAt: admin.firestore.FieldValue.serverTimestamp()});
    try {
      const uid = String(m.uid || "");
      const sender = uid ? await db.doc("users/" + uid).get() : null;
      if (!sender || !sender.exists || !APPROVED.includes(sender.get("role"))) return done("refused", "sender not approved");

      let to = [...new Set([].concat(m.to || []).map(addr).filter(Boolean))];
      if (!to.length) return done("refused", "no recipients");
      if (to.length > MAX_RECIPIENTS) return done("refused", "too many recipients");
      if (to.some((a) => !a.endsWith("@" + DOMAIN))) return done("refused", "outside address");
      const known = await knownAddresses(to);
      to = to.filter((a) => known.has(a));
      if (!to.length) return done("refused", "no recipient has an account");

      if (!(await underLimit(uid))) return done("refused", "hourly limit");

      const msg = m.message || {};
      const replyTo = addr(m.replyTo);
      const fromName = clean((String(m.from || "").match(/^"([^"]*)"/) || [])[1] || "AFM On-Call", 80).replace(/"/g, "");
      const attachments = (Array.isArray(msg.attachments) ? msg.attachments : []).slice(0, 5).map((a) => ({
        filename: clean(a.filename, 120) || "attachment",
        content: String(a.content || ""),
        encoding: a.encoding === "base64" ? "base64" : undefined,
        contentType: clean(a.contentType, 120) || undefined,
      }));
      const size = attachments.reduce((n, a) => n + a.content.length, 0);
      if (size > 3e6) return done("refused", "attachments too large");

      await mailer().sendMail({
        from: {name: fromName, address: SENDER},
        to,
        replyTo: replyTo.endsWith("@" + DOMAIN) ? replyTo : undefined,
        subject: clean(msg.subject, 200) || "On-Call",
        text: String(msg.text || "").slice(0, 20000),
        attachments,
      });
      return done("sent");
    } catch (e) {
      logger.error("sendMail failed", {id: event.params.id, err: String(e && e.message || e)});
      return done("error", String(e && e.message || e).slice(0, 300));
    }
  });
