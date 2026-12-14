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

/* ---------- Techs without an account: Accept / Decline by email ---------- */
const crypto = require("crypto");
const RESPOND_URL = "https://us-central1-afm-oncall.cloudfunctions.net/respond";
const APP_URL = "https://camiloara96.github.io/oncall/";
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"}[c]));

// The crew member's email exactly as the supervisor entered it in the area, so the app can't be used to email anyone else.
async function crewEmail(areaId, techId) {
  const a = await db.doc("areas/" + areaId).get();
  if (!a.exists) return "";
  let rec = {};
  try { rec = JSON.parse(a.get("data") || "{}"); } catch (e) { return ""; }
  const techs = ((rec.s || rec).techs) || [];
  const t = techs.find((x) => x && x.id === techId);
  return t && t.email ? addr(t.email) : "";
}

// A new request to a tech with no account: email them a private link.
exports.peerEmail = onDocumentCreated(
  {document: "requests/{id}", secrets: [SMTP_PASSWORD], retry: false, timeoutSeconds: 60},
  async (event) => {
    const snap = event.data;
    if (!snap || snap.get("status") !== "peer") return;
    let r = {};
    try { r = JSON.parse(snap.get("data") || "{}"); } catch (e) { return; }
    if (!r.peerByEmail || r.peerUser) return;
    const peerTech = r.mode === "take" ? r.ownerTech : r.takerTech;
    const to = await crewEmail(r.area, peerTech);
    if (!to || /@(sample\.test|example\.com)$/.test(to)) return;
    const token = crypto.randomBytes(24).toString("base64url");
    await db.doc("peertokens/" + event.params.id).set({hash: sha(token), email: to, at: admin.firestore.FieldValue.serverTimestamp()});
    const link = RESPOND_URL + "?r=" + encodeURIComponent(event.params.id) + "&t=" + token;
    const what = String(r.desc || "a change to the on-call schedule").slice(0, 300);
    try {
      await mailer().sendMail({
        from: {name: clean((r.areaName || "AFM") + " On-Call – " + (r.reqName || ""), 80), address: SENDER},
        to, subject: clean("Request from " + (r.reqName || "a coworker") + ": " + what, 200),
        text: (r.reqName || "A coworker") + " asks: " + what + "." + (r.reason ? "\nReason: " + r.reason : "") +
          "\n\nAccept or decline here (no sign-in needed):\n" + link +
          "\n\nIf you accept, " + "your supervisor approves it next.",
      });
    } catch (e) {
      logger.error("peerEmail failed", {id: event.params.id, err: String(e && e.message || e)});
    }
  });

function page(title, body) {
  return "<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>" +
    "<meta name=robots content=noindex><title>" + esc(title) + "</title><style>" +
    "body{font:17px/1.5 -apple-system,system-ui,sans-serif;margin:0;background:#eef2f6;color:#15202b}" +
    "main{max-width:440px;margin:0 auto;padding:28px 20px}h1{font-size:24px;margin:0 0 6px}.card{background:#fff;border-radius:16px;padding:20px;margin-top:16px}" +
    ".hint{color:#5b6b7b;font-size:15px}button{display:block;width:100%;min-height:52px;border-radius:12px;font:700 18px system-ui;margin-top:12px;border:1px solid #c9d3dd;background:#fff;color:#15202b}" +
    "button.ok{background:#1360b0;border-color:#1360b0;color:#fff}@media(prefers-color-scheme:dark){body{background:#0f1720;color:#e6edf3}.card{background:#18222d}button{background:#18222d;color:#e6edf3;border-color:#33414f}.hint{color:#9fb0c0}}" +
    "</style></head><body><main><p class=hint>AFM On-Call</p>" + body + "</main></body></html>";
}

// The link in the email. GET shows the choice (email scanners only GET); POST records it.
exports.respond = onRequest({secrets: [SMTP_PASSWORD], timeoutSeconds: 60}, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const id = String((req.query.r || req.body && req.body.r) || "");
  const token = String((req.query.t || req.body && req.body.t) || "");
  const ref = id ? db.doc("requests/" + id) : null;
  const tok = id ? await db.doc("peertokens/" + id).get() : null;
  const doc = ref ? await ref.get() : null;
  if (!tok || !tok.exists || !doc || !doc.exists || !token || tok.get("hash") !== sha(token)) {
    return res.status(404).send(page("Link not valid", "<div class=card><h1>This link isn’t valid anymore</h1><p>The request may have been answered or cancelled already.</p></div>"));
  }
  let r = {};
  try { r = JSON.parse(doc.get("data") || "{}"); } catch (e) { r = {}; }
  const who = esc(r.reqName || "A coworker"), what = esc(r.desc || "a change to the on-call schedule");
  if (doc.get("status") !== "peer") {
    await tok.ref.delete();
    return res.send(page("Already answered", "<div class=card><h1>Already taken care of</h1><p>This request was already answered or cancelled.</p></div>"));
  }
  if (req.method !== "POST") {
    return res.send(page("Request from " + (r.reqName || ""),
      "<h1>" + who + " asks</h1><div class=card><p><strong>" + what + "</strong></p>" + (r.reason ? "<p class=hint>“" + esc(r.reason) + "”</p>" : "") +
      "<form method=post><input type=hidden name=r value='" + esc(id) + "'><input type=hidden name=t value='" + esc(token) + "'>" +
      "<button class=ok name=a value=ok>Accept</button><button name=a value=no>Decline</button></form>" +
      "<p class=hint>If you accept, your supervisor approves it next.</p></div>"));
  }
  const ok = String(req.body && req.body.a) === "ok";
  const name = r.peerName || "The other tech";
  r.status = ok ? "sup" : "declined";
  if (!ok) r.decidedBy = "";
  r.log = (r.log || []).concat([{at: new Date().toISOString(), by: "", text: name + (ok ? " accepted by email." : " declined by email.")}]);
  await db.runTransaction(async (t) => {
    const cur = await t.get(ref);
    if (!cur.exists || cur.get("status") !== "peer") throw new Error("changed");
    t.update(ref, {status: r.status, by: "server", data: JSON.stringify(r)});
    t.delete(tok.ref);
  }).catch(() => null);
  // Tell the next person.
  try {
    const target = ok ? r.sup : r.reqUser;
    const u = target ? await db.doc("users/" + target).get() : null;
    const to = u && u.exists ? addr(u.get("email")) : "";
    if (to.endsWith("@" + DOMAIN)) {
      await mailer().sendMail({
        from: {name: clean((r.areaName || "AFM") + " On-Call", 80), address: SENDER}, to,
        subject: clean((ok ? "Approve? " : "Declined: ") + (r.desc || "on-call change"), 200),
        text: ok ? (r.desc || "A change") + ". " + name + " agreed by email. Please approve or decline in the app:\n" + APP_URL
                 : name + " declined: " + (r.desc || "your request") + ".\n" + APP_URL,
      });
    }
  } catch (e) {
    logger.error("respond notify failed", {id, err: String(e && e.message || e)});
  }
  return res.send(page("Thanks", "<div class=card><h1>" + (ok ? "Accepted ✓" : "Declined") + "</h1><p>" +
    (ok ? "Thanks! Your supervisor approves it next." : "Thanks. " + who + " will be told.") + "</p></div>"));
});

/* ---------- Area list for the sign-up form ----------
   Anyone opening the sign-up page can read public/areas: just each area's name and supervisor. */
const {onDocumentWritten} = require("firebase-functions/v2/firestore");
exports.publicAreas = onDocumentWritten({document: "areas/{id}", retry: false}, async () => {
  const [areas, users] = await Promise.all([db.collection("areas").get(), db.collection("users").get()]);
  const names = {}, sample = {};
  users.forEach((u) => { names[u.id] = u.get("name") || ""; if (u.get("sample")) sample[u.id] = true; });
  const list = [];
  areas.forEach((a) => {
    let rec = {};
    try { rec = JSON.parse(a.get("data") || "{}"); } catch (e) { return; }
    const st = rec.s || {};
    const owner = a.get("owner") || rec.owner;
    if (!st.area || !names[owner]) return;            // skip broken or orphaned areas
    list.push({id: a.id, name: String(st.area).slice(0, 60) + (sample[owner] ? " (sample)" : ""), sup: String(names[owner]).slice(0, 60)});
  });
  list.sort((x, y) => x.name.localeCompare(y.name));
  await db.doc("public/areas").set({list, at: admin.firestore.FieldValue.serverTimestamp()});
});
