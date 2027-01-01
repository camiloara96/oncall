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

// Someone's account, by company email or by the phone number they confirmed.
async function uidByPhone(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.length === 11 && d[0] === "1") d = d.slice(1);
  if (d.length !== 10) return null;
  const s = await db.collection("users").where("phone", "==", d).limit(2).get();
  return s.size === 1 ? s.docs[0].id : null;
}
async function uidOfTech(t) {
  return t ? (await uidByEmail(t.email)) || (await uidByPhone(t.phone)) : null;
}

// Which of these addresses belong to people with accounts, or are listed in an area's crew
// (techs without an account still get their schedule emails and their invite).
async function knownAddresses(list) {
  const found = new Set();
  for (let i = 0; i < list.length; i += 30) {
    const snap = await db.collection("users").where("email", "in", list.slice(i, i + 30)).get();
    snap.forEach((d) => found.add(addr(d.get("email"))));
  }
  if (list.some((a) => !found.has(a))) {
    const areas = await db.collection("areas").get();
    areas.forEach((a) => {
      if (a.get("review")) return;
      let rec = {};
      try { rec = JSON.parse(a.get("data") || "{}"); } catch (e) { return; }
      const st = rec.s || rec;
      (st.techs || []).forEach((t) => { if (t && t.email) found.add(addr(t.email)); });
      Object.values(st.guests || {}).forEach((g) => { if (g && g.email) found.add(addr(g.email)); });
    });
  }
  return found;
}

/* Sends one email the app queued in outbox/{id}, after checking:
   - the person who queued it is approved,
   - every recipient is an @allfloridamechanical.com address that has an account or is in a crew,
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
      if (sender.get("review")) return done("refused", "App Store reviewer demo: no real emails");

      let to = [...new Set([].concat(m.to || []).map(addr).filter(Boolean))];
      if (!to.length) return done("refused", "no recipients");
      if (to.length > MAX_RECIPIENTS) return done("refused", "too many recipients");
      if (to.some((a) => !a.endsWith("@" + DOMAIN))) return done("refused", "outside address");
      const known = await knownAddresses(to);
      to = to.filter((a) => known.has(a));
      if (!to.length) return done("refused", "no recipient has an account or is in a crew");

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
// Looks in the confirmed schedule first, then in the one waiting to go live (a tech who was just added).
async function crewEmail(areaId, techId) {
  for (const col of ["areas/", "drafts/"]) {
    const a = await db.doc(col + areaId).get();
    if (!a.exists) continue;
    let rec = {};
    try { rec = JSON.parse(a.get("data") || "{}"); } catch (e) { continue; }
    const t = (((rec.s || rec).techs) || []).find((x) => x && x.id === techId);
    if (t && t.email) return addr(t.email);
  }
  return "";
}

// A new request to a tech with no account: email them a private link.
exports.peerEmail = onDocumentCreated(
  {document: "requests/{id}", secrets: [SMTP_PASSWORD], retry: false, timeoutSeconds: 60},
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    let r = {};
    try { r = JSON.parse(snap.get("data") || "{}"); } catch (e) { return; }
    if (isAsk(r)) return askByEmail(event.params.id, snap, r);
    if (snap.get("status") !== "peer") return;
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

// A supervisor asking a tech to approve new on-call days before the change goes live.
const isAsk = (r) => !!r && r.kind === "ack" && r.ask === true;
async function askByEmail(id, snap, r) {
  if (snap.get("status") !== "pending" || r.techUser) return;
  const ar = await db.doc("areas/" + r.area).get();
  if (!ar.exists || ar.get("review")) return;  // demo and test areas never email anyone
  const to = await crewEmail(r.area, r.tech);
  if (!to || !to.endsWith("@" + DOMAIN)) return;
  const token = crypto.randomBytes(24).toString("base64url");
  await db.doc("peertokens/" + id).set({hash: sha(token), email: to, at: admin.firestore.FieldValue.serverTimestamp()});
  const link = RESPOND_URL + "?r=" + encodeURIComponent(id) + "&t=" + token;
  try {
    await mailer().sendMail({
      from: {name: clean((r.areaName || "AFM") + " On-Call – " + (r.byName || ""), 80), address: SENDER},
      to, subject: clean("Can you approve this on-call change?", 200),
      text: (r.byName || "Your supervisor") + " wants to change your on-call days.\n\n" + String(r.desc || "").slice(0, 600) +
        "\n\nApprove or say no here (no sign-in needed):\n" + link + "\n\nNothing changes until everyone involved approves.",
    });
  } catch (e) {
    logger.error("askByEmail failed", {id, err: String(e && e.message || e)});
  }
}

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
  if (isAsk(r)) return respondAsk(req, res, ref, tok, doc, r, id, token);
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

async function respondAsk(req, res, ref, tok, doc, r, id, token) {
  const boss = esc(r.byName || "Your supervisor");
  if (doc.get("status") !== "pending") {
    await tok.ref.delete();
    return res.send(page("Already answered", "<div class=card><h1>Already taken care of</h1><p>This was already answered or cancelled.</p></div>"));
  }
  if (req.method !== "POST") {
    return res.send(page("On-call change",
      "<h1>" + boss + " wants to change your on-call days</h1><div class=card><p><strong>" + esc(r.desc || "") + "</strong></p>" +
      "<form method=post><input type=hidden name=r value='" + esc(id) + "'><input type=hidden name=t value='" + esc(token) + "'>" +
      "<button class=ok name=a value=ok>Approve</button><button name=a value=no>I can’t</button></form>" +
      "<p class=hint>Nothing changes until everyone involved approves.</p></div>"));
  }
  const ok = String(req.body && req.body.a) === "ok";
  let saved = true;
  await db.runTransaction(async (t) => {
    const cur = await t.get(ref);
    if (!cur.exists || cur.get("status") !== "pending") throw new Error("changed");
    r.status = ok ? "ok" : "problem"; r.decidedAt = new Date().toISOString(); r.byEmail = true;
    t.update(ref, {status: r.status, by: "server", data: JSON.stringify(r)});
    t.delete(tok.ref);
  }).catch(() => { saved = false; });
  if (!saved) return res.send(page("Already answered", "<div class=card><h1>Already taken care of</h1><p>This was already answered or cancelled.</p></div>"));
  return res.send(page("Thanks", "<div class=card><h1>" + (ok ? "Approved ✓" : "Got it") + "</h1><p>" +
    (ok ? "Thanks! The change goes live once everyone approves." : "Thanks. " + boss + " will be told.") + "</p></div>"));
}

/* ---------- A change that waits for the techs ----------
   drafts/{area} holds the new schedule (kind "wait") and the list of questions sent to the techs (rids).
   When the last one says yes, it goes live here, even if the supervisor's app is closed.
   Anything confirmed on the live schedule in the meantime (like a trade) is kept. */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function merge3(base, live, mine) {
  const PARTS = ["overrides", "covers", "guests", "hol"], out = JSON.parse(JSON.stringify(live)), clash = [];
  const put = (o, k, v) => { if (v === undefined) delete o[k]; else o[k] = v; };
  new Set([...Object.keys(base), ...Object.keys(live), ...Object.keys(mine)]).forEach((k) => {
    const b = base[k], l = live[k], d = mine[k];
    if (same(b, d)) return;
    if (same(b, l) || same(l, d)) return put(out, k, d);
    if (PARTS.includes(k)) {
      const B = b || {}, L = l || {}, D = d || {}, o = {...L};
      new Set([...Object.keys(B), ...Object.keys(L), ...Object.keys(D)]).forEach((w) => {
        if (same(B[w], D[w])) return;
        if (!same(B[w], L[w]) && !same(L[w], D[w])) clash.push(k + ":" + w);
        put(o, w, D[w]);
      });
      out[k] = o;
      return;
    }
    if (k !== "approval") clash.push(k);
    put(out, k, d);
  });
  return {s: out, clash};
}
async function applyWaiting(areaId, batch) {
  const dref = db.doc("drafts/" + areaId), aref = db.doc("areas/" + areaId);
  return db.runTransaction(async (t) => {
    const ds = await t.get(dref);
    if (!ds.exists) return {state: "gone"};
    const d = parse(ds);
    if (d.kind !== "wait" || d.batch !== batch || !Array.isArray(d.rids) || !d.rids.length) return {state: "gone"};
    const [as, ...rs] = await t.getAll(aref, ...d.rids.map((x) => db.doc("requests/" + x)));
    if (!as.exists) return {state: "gone"};
    if (rs.some((x) => !x.exists || x.get("status") !== "ok")) return {state: "waiting"};
    const rec = parse(as), m = merge3(d.base || rec.s, rec.s, d.s);
    const reqs = rs.map((x) => parse(x));
    if (m.clash.length) {
      d.stale = true;
      t.update(dref, {data: JSON.stringify(d)});
      return {state: "stale", by: d.by, areaName: reqs[0].areaName || ""};
    }
    const now = new Date().toISOString();
    rec.s = m.s; rec.rev = (rec.rev || 0) + 1; rec.updatedAt = now; rec.updatedBy = d.by;
    rec.changes = (Array.isArray(rec.changes) ? rec.changes : []).concat([{at: now, by: d.by, text: (d.text ? d.text + " " : "") + "Approved by " + reqs.map((r) => r.techName).join(", ") + "."}]).slice(-40);
    t.update(aref, {data: JSON.stringify(rec)});
    t.delete(dref);
    rs.forEach((x, i) => { t.update(x.ref, {data: JSON.stringify({...reqs[i], status: "ok", live: true})}); });
    return {state: "live", by: d.by, areaName: reqs[0].areaName || "", reqs};
  });
}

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
    if (!st.area || !names[owner] || a.get("review")) return;  // skip broken, orphaned and the App Store demo area
    list.push({id: a.id, name: String(st.area).slice(0, 60) + (sample[owner] ? " (sample)" : ""), sup: String(names[owner]).slice(0, 60)});
  });
  list.sort((x, y) => x.name.localeCompare(y.name));
  await db.doc("public/areas").set({list, at: admin.firestore.FieldValue.serverTimestamp()});
});

/* ---------- Push notifications (iPhone, iPad and Mac app) ----------
   Sent straight to Apple (APNs) with the push key in APNS_KEY_P8 / APNS_KEY_ID.
   The app saves each device's token in devices/{uid}.tokens. Kept to a minimum:
   - the other tech when asked to trade or cover; the area's crew when days are opened up
   - the supervisor once it's their turn to approve
   - managers only for double coverage
   - the techs involved when a request is approved, declined or denied
   - a tech when their supervisor changes their days
   - admins and managers when a new person is ready to be approved
   - on-call reminders: Friday 3 PM for the weekend, and 6 PM the evening before a turn starts */
const http2 = require("http2");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const APNS_KEY_P8 = defineSecret("APNS_KEY_P8");
const APNS_KEY_ID = defineSecret("APNS_KEY_ID");
const TEAM_ID = "7B2MT8FFTG";
const BUNDLE_ID = "com.camiloara96.oncall";
const TZ = "America/New_York";
const PUSH_SECRETS = [APNS_KEY_P8, APNS_KEY_ID];

let jwtCache = {at: 0, token: ""};
function apnsJwt() {
  const now = Math.floor(Date.now() / 1000);
  if (jwtCache.token && now - jwtCache.at < 45 * 60) return jwtCache.token;
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const kid = APNS_KEY_ID.value().trim();
  const head = b64u({alg: "ES256", kid}) + "." + b64u({iss: TEAM_ID, iat: now});
  const key = crypto.createPrivateKey(APNS_KEY_P8.value().replace(/\\n/g, "\n").trim() + "\n");
  const sig = crypto.sign("sha256", Buffer.from(head), {key, dsaEncoding: "ieee-p1363"}).toString("base64url");
  jwtCache = {at: now, token: head + "." + sig};
  return jwtCache.token;
}

// One HTTP/2 connection per batch. Returns the tokens Apple says are dead.
function apnsSend(tokens, payload) {
  return new Promise((resolve) => {
    if (!tokens.length) return resolve([]);
    const dead = [];
    let left = tokens.length, auth;
    try { auth = "bearer " + apnsJwt(); } catch (e) { logger.error("push key problem", {err: String(e && e.message || e)}); return resolve([]); }
    const client = http2.connect("https://api.push.apple.com");
    const finish = () => { if (--left === 0) { client.close(); resolve(dead); } };
    client.on("error", (e) => { logger.error("APNs connection", {err: String(e && e.message || e)}); try { client.close(); } catch (x) {} resolve(dead); });
    const body = JSON.stringify(payload);
    tokens.forEach((tok) => {
      const req = client.request({
        ":method": "POST", ":path": "/3/device/" + tok,
        "authorization": auth, "apns-topic": BUNDLE_ID, "apns-push-type": "alert", "apns-priority": "10",
        "content-type": "application/json",
      });
      let status = 0, data = "";
      req.on("response", (h) => { status = h[":status"]; });
      req.setEncoding("utf8");
      req.on("data", (c) => { data += c; });
      req.on("end", () => {
        if (status !== 200) {
          let reason = "";
          try { reason = JSON.parse(data).reason || ""; } catch (e) { /* empty */ }
          if (status === 410 || reason === "BadDeviceToken" || reason === "Unregistered" || reason === "DeviceTokenNotForTopic") dead.push(tok);
          else logger.warn("APNs refused", {status, reason});
        }
        finish();
      });
      req.on("error", () => finish());
      req.end(body);
    });
  });
}

// Push to these people (user ids). Skips sample people and anyone without the app.
async function pushTo(uids, title, body, tag) {
  uids = [...new Set((uids || []).filter(Boolean))];
  if (!uids.length) return;
  const snaps = await Promise.all(uids.map((u) => db.doc("devices/" + u).get()));
  const owner = {}, toks = [];
  snaps.forEach((s, i) => { if (!s.exists) return; Object.keys(s.get("tokens") || {}).forEach((t) => { if (/^[0-9a-f]{40,200}$/i.test(t)) { toks.push(t); owner[t] = uids[i]; } }); });
  if (!toks.length) return;
  const dead = await apnsSend(toks, {aps: {alert: {title: clean(title, 120), body: clean(body, 300)}, sound: "default", "thread-id": tag || "oncall"}});
  await Promise.all(dead.map((t) => db.doc("devices/" + owner[t]).update({["tokens." + t]: admin.firestore.FieldValue.delete()}).catch(() => null)));
  logger.info("push", {tag, people: uids.length, devices: toks.length, dead: dead.length});
}

async function roleUids(roles) {
  const snap = await db.collection("users").where("role", "in", roles).get();
  return snap.docs.filter((d) => !d.get("sample")).map((d) => d.id);
}
async function uidByEmail(email) {
  email = addr(email);
  if (!email) return null;
  const s = await db.collection("users").where("email", "==", email).limit(1).get();
  return s.empty ? null : s.docs[0].id;
}
async function crewUids(areaId, exceptTech) {
  const a = await db.doc("areas/" + areaId).get();
  if (!a.exists) return [];
  let rec = {};
  try { rec = JSON.parse(a.get("data") || "{}"); } catch (e) { return []; }
  const techs = ((rec.s || rec).techs || []).filter((t) => t && t.id !== exceptTech && (t.email || t.phone));
  return (await Promise.all(techs.map((t) => uidOfTech(t)))).filter(Boolean);
}
const parse = (snap) => { try { return JSON.parse(snap.get("data") || "{}"); } catch (e) { return {}; } };

// A plain email to one person with an account (skipped if they're the one who just acted).
async function mailPerson(uid, actor, r, subject, text) {
  if (!uid || uid === actor) return;
  const u = await db.doc("users/" + uid).get(), to = u.exists && !u.get("review") ? addr(u.get("email")) : "";
  if (!to.endsWith("@" + DOMAIN)) return;
  await mailer().sendMail({from: {name: clean((r.areaName || "AFM") + " On-Call", 80), address: SENDER}, to, subject: clean(subject, 200), text})
    .catch((e) => logger.error("mailPerson failed", {err: String(e && e.message || e)}));
}

/* A schedule was just confirmed for the first time: tell its crew. */
exports.pushConfirmed = onDocumentWritten({document: "areas/{id}", secrets: PUSH_SECRETS, retry: false, timeoutSeconds: 60}, async (event) => {
  const before = event.data && event.data.before, after = event.data && event.data.after;
  if (!before || !before.exists || !after || !after.exists || after.get("review")) return;
  const status = (d) => ((parse(d).s || {}).approval || {}).status;
  if (status(before) === "confirmed" || status(after) !== "confirmed") return;
  const rec = parse(after);
  await pushTo((await crewUids(event.params.id)).filter((u) => u !== rec.updatedBy), (rec.s.area || "On-call") + " schedule confirmed", "Your on-call schedule is ready. Open the app to see your weeks.", "conf-" + event.params.id);
});

exports.pushRequests = onDocumentWritten({document: "requests/{id}", secrets: [...PUSH_SECRETS, SMTP_PASSWORD], retry: false, timeoutSeconds: 60}, async (event) => {
  const before = event.data && event.data.before, after = event.data && event.data.after;
  if (!after || !after.exists) return;
  const s1 = before && before.exists ? before.get("status") : "", s2 = after.get("status");
  if (s1 === s2) return;
  const r = parse(after), actor = after.get("by"), not = (list) => list.filter((u) => u && u !== actor);
  if (actor) { const a = await db.doc("users/" + actor).get(); if (a.exists && a.get("review")) {
    // App Store reviewer and the test supervisor: nobody is notified, but an approved change still goes live in their own area.
    if (isAsk(r) && s2 === "ok") { const ar = await db.doc("areas/" + r.area).get(); if (ar.exists && ar.get("review")) await applyWaiting(r.area, r.batch); }
    return;
  } }
  const area = r.areaName ? r.areaName + " · " : "";

  if (r.kind === "swap") {
    const what = r.desc || describeSwap(r);
    const involved = [r.reqUser, r.takerUser, r.ownerUser];
    if (s2 === "peer" && r.peerUser) return pushTo(not([r.peerUser]), "Request from " + (r.reqName || "a coworker"), what + ". Accept or decline in the app.", "req-" + event.params.id);
    if (s2 === "sup") return pushTo(not([r.sup]), area + "Approve?", what + ".", "req-" + event.params.id);
    if (s2 === "open") {
      await pushTo(not([r.reqUser]), area + "Approved", "Your days are open for the crew to take: " + swapWhen(r) + ".", "req-" + event.params.id);
      return pushTo(not(await crewUids(r.area, r.reqTech)).filter((u) => u !== r.reqUser), area + "Open on-call days", (r.reqName || "A coworker") + "’s on-call days are open: " + swapWhen(r) + ". Take them in the app.", "req-" + event.params.id);
    }
    if (s2 === "mgr") return pushTo(not(await roleUids(["manager", "admin"])), area + "Manager OK needed", what + " (double coverage).", "req-" + event.params.id);
    if (s2 === "approved") return pushTo(not(involved), area + "Approved", what + ".", "req-" + event.params.id);
    if (s2 === "declined" || s2 === "denied") return pushTo(not(s1 === "approved" ? involved : [r.reqUser]), area + (s2 === "denied" ? "Denied" : "Declined"), what + ".", "req-" + event.params.id);
    return;
  }
  if (r.kind === "dbl") {
    const what = (r.byName || "Someone") + " covering " + (r.forName || "") + " on " + (r.daysText || "");
    if (s2 === "mgr" && !s1) return pushTo(not(await roleUids(["manager", "admin"])), area + "Manager OK needed", what + ", but already on call then (double coverage).", "req-" + event.params.id);
    if (s2 === "approved" || s2 === "denied") return pushTo(not([r.by]), area + (s2 === "approved" ? "Approved" : "Denied"), what + ".", "req-" + event.params.id);
    return;
  }
  if (isAsk(r)) {
    const tag = "ask-" + r.batch;
    if (s2 === "pending" && !s1) return pushTo(not([r.techUser]), area + "Can you approve this?", (r.byName || "Your supervisor") + " wants to change your on-call days. " + String(r.desc || "").slice(0, 160), tag);
    if (s2 === "problem") {
      await pushTo(not([r.supUser]), area + (r.techName || "A tech") + " can’t", (r.techName || "A tech") + " said no to the change. Nothing went live.", tag);
      return mailPerson(r.supUser, actor, r, (r.techName || "A tech") + " said no to the on-call change", (r.techName || "A tech") + " can’t take the change: " + String(r.desc || "") + "\n\nNothing went live. Open the app to change it:\n" + APP_URL);
    }
    if (s2 !== "ok") return;
    const out = await applyWaiting(r.area, r.batch);
    if (out.state === "stale") return pushTo([out.by], area + "Check your change", "Everyone approved, but the schedule changed in the meantime. Open the app to finish.", tag);
    if (out.state !== "live") return;
    await pushTo([out.by, r.supUser], area + "It’s live", "Everyone approved. The new schedule is live.", tag);
    await pushTo(out.reqs.map((x) => x.techUser).filter((u) => u && u !== out.by), area + "It’s live", "Your new on-call days are confirmed.", tag);
    // Techs without an account hear it by email.
    for (const x of out.reqs.filter((q) => !q.techUser)) {
      const to = await crewEmail(x.area, x.tech);
      if (!to.endsWith("@" + DOMAIN)) continue;
      await mailer().sendMail({from: {name: clean((x.areaName || "AFM") + " On-Call – " + (x.byName || ""), 80), address: SENDER}, to,
        subject: "Your new on-call days are confirmed", text: String(x.desc || "").replace("Would be on call", "Now on call").replace("Would be off", "No longer on call") + "\n\nEveryone approved, so this is live now."}).catch((e) => logger.error("live mail failed", {err: String(e && e.message || e)}));
    }
    return;
  }
  if (r.kind === "ack") {
    if (s2 === "pending" && !s1) return pushTo(not([r.techUser]), area + "Your on-call days changed", (r.byName || "Your supervisor") + " changed your on-call schedule. Open the app to see it.", "ack");
    return;
  }
  // Supervisor asking another area's supervisor to borrow a tech.
  if (r.toSup && r.fromSup) {
    if (s2 === "pending" && !s1) return pushTo(not([r.toSup]), "Cover request from " + (r.fromAreaName || "another area"), (r.techName || "Your tech") + " to cover " + (r.forName || "") + " on " + (r.daysText || "") + ". OK or decline in the app.", "req-" + event.params.id);
    if (s2 === "ok" || s2 === "no") return pushTo(not([r.fromSup]), (s2 === "ok" ? "OK’d: " : "Declined: ") + (r.techName || "cover"), (r.techName || "") + " covering " + (r.forName || "") + " on " + (r.daysText || "") + ".", "req-" + event.params.id);
  }
});

// "Sat, Dec 19 – Sun, Dec 20", from the week start and day numbers in a request.
function swapWhen(r) {
  if (!r.wk || !Array.isArray(r.days) || !r.days.length) return "";
  const ds = r.days.slice().sort((a, b) => a - b).map((n) => plusDays(r.wk, n));
  const run = ds.every((d, i) => !i || d === plusDays(ds[i - 1], 1));
  return ds.length === 1 ? nice(ds[0]) : run ? nice(ds[0]) + " – " + nice(ds[ds.length - 1]) : ds.map(nice).join(", ");
}
function describeSwap(r) {
  const w = swapWhen(r), on = w ? " (" + w + ")" : "";
  if (r.mode === "take") return (r.takerName || "Someone") + " wants to take " + (r.ownerName || "someone") + "’s on-call days" + on;
  if (r.mode === "open") return (r.ownerName || "Someone") + " wants to give away on-call days" + on;
  return (r.ownerName || "Someone") + " gives on-call days to " + (r.takerName || "someone") + on;
}

// A new person finished signing up (email and phone confirmed, area picked for techs): tell admins and managers.
const readyForApproval = (d) => !!d && d.role === "pending" && !!d.phone && (d.want !== "tech" || !!d.wantArea);
exports.pushSignups = onDocumentWritten({document: "users/{uid}", secrets: PUSH_SECRETS, retry: false, timeoutSeconds: 60}, async (event) => {
  const b = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
  const a = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
  if (!readyForApproval(a) || readyForApproval(b) || a.sample) return;
  const role = {tech: "tech", supervisor: "supervisor", manager: "manager", office: "office user", admin: "admin"}[a.want] || "account";
  return pushTo(await roleUids(["manager", "admin"]), "New " + role + " to approve", (a.name || a.email) + (a.wantAreaName ? " · " + a.wantAreaName : "") + ". Approve or decline in the app.", "signup");
});

/* ---------- On-call reminders ----------
   The app keeps oncall/{areaId} = {name, days: {"YYYY-MM-DD": [uid, ...]}} up to date for the next 6 weeks. */
function nyToday() {
  return new Intl.DateTimeFormat("en-CA", {timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"}).format(new Date());
}
const plusDays = (iso, n) => new Date(Date.parse(iso + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const nice = (iso) => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", {timeZone: "UTC", weekday: "short", month: "short", day: "numeric"});
const onDay = (doc, iso) => (doc.days && doc.days[iso]) || [];

async function remind(kind) {
  const today = nyToday(), snap = await db.collection("oncall").get(), sends = [];
  snap.forEach((s) => {
    const d = s.data() || {}, name = d.name || "your area";
    if (kind === "weekend") {
      const sat = plusDays(today, 1), sun = plusDays(today, 2), a = onDay(d, sat), b = onDay(d, sun);
      [...new Set(a.concat(b))].forEach((u) => {
        const when = a.includes(u) && b.includes(u) ? "Saturday and Sunday" : a.includes(u) ? "Saturday" : "Sunday";
        sends.push([u, "On call this weekend", "You’re on call for " + name + " " + when + "."]);
      });
    } else {
      const tom = plusDays(today, 1);
      onDay(d, tom).filter((u) => !onDay(d, today).includes(u)).forEach((u) => {
        let end = tom;
        while (onDay(d, plusDays(end, 1)).includes(u) && end < plusDays(tom, 30)) end = plusDays(end, 1);
        sends.push([u, "On call tomorrow", "You’re on call for " + name + " " + (end === tom ? "tomorrow, " + nice(tom) : "from tomorrow, " + nice(tom) + ", through " + nice(end)) + "."]);
      });
    }
  });
  for (const [u, t, b] of sends) await pushTo([u], t, b, "reminder");
  logger.info("reminders", {kind, today, sent: sends.length});
}

// Fridays 3 PM: everyone on call Saturday or Sunday.
exports.remindWeekend = onSchedule({schedule: "0 15 * * 5", timeZone: TZ, secrets: PUSH_SECRETS, retryCount: 0}, () => remind("weekend"));
// Every evening 6 PM: anyone whose turn starts tomorrow. Not Fridays: the 3 PM reminder already covered Saturday.
exports.remindTomorrow = onSchedule({schedule: "0 18 * * 0-4,6", timeZone: TZ, secrets: PUSH_SECRETS, retryCount: 0}, () => remind("tomorrow"));

/* ---------- Sign-up confirmation and password-reset emails ----------
   Firebase's own emails come from noreply@afm-oncall.firebaseapp.com, which company mail filters
   often quarantine. These go out through the same Gmail sender as the rest of the app's emails.
   POST {kind:"verify"} with "Authorization: Bearer <ID token>", or {kind:"reset", email}. */
const SITE = "https://camiloara96.github.io/oncall/";
const AUTH_MAX_PER_HOUR = 4;
async function authMailAllowed(key) {
  const ref = db.doc("authmail/" + key.replace(/[^a-z0-9@._-]/gi, "_"));
  return db.runTransaction(async (t) => {
    const s = await t.get(ref), now = Date.now();
    const recent = ((s.exists && s.get("at")) || []).filter((x) => now - x < 3600e3);
    if (recent.length >= AUTH_MAX_PER_HOUR) return false;
    recent.push(now);
    t.set(ref, {at: recent});
    return true;
  });
}
function authMailHtml(title, intro, button, link, outro) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;"}[c]));
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#14213d">
<h2 style="margin:0 0 12px">${esc(title)}</h2><p style="font-size:16px;line-height:1.45">${esc(intro)}</p>
<p style="margin:24px 0"><a href="${esc(link)}" style="background:#1d5fbf;color:#fff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:600;display:inline-block">${esc(button)}</a></p>
<p style="font-size:13px;color:#667">${esc(outro)}</p>
<p style="font-size:12px;color:#889;word-break:break-all">If the button doesn't work, copy this link into your browser:<br>${esc(link)}</p></div>`;
}
exports.authMail = onRequest({secrets: [SMTP_PASSWORD], timeoutSeconds: 30, cors: ["https://camiloara96.github.io", /^capacitor:\/\//, /^http:\/\/localhost/]}, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ok: false});
  const kind = req.body && req.body.kind;
  try {
    if (kind === "verify") {
      const m = /^Bearer (.+)$/.exec(req.get("Authorization") || "");
      if (!m) return res.status(401).json({ok: false, error: "signin"});
      const tok = await admin.auth().verifyIdToken(m[1]);
      const user = await admin.auth().getUser(tok.uid);
      const email = addr(user.email);
      if (!email || !email.endsWith("@" + DOMAIN)) return res.status(400).json({ok: false, error: "domain"});
      if (user.emailVerified) return res.json({ok: true, already: true});
      if (!(await authMailAllowed("v_" + tok.uid))) return res.status(429).json({ok: false, error: "wait"});
      const link = await admin.auth().generateEmailVerificationLink(email, {url: SITE});
      await mailer().sendMail({from: {name: "AFM On-Call", address: SENDER}, to: email, subject: "Confirm your email for AFM On-Call",
        text: "Hi" + (user.displayName ? " " + user.displayName : "") + ",\n\nTap this link to confirm your email for AFM On-Call:\n" + link + "\n\nThen go back to the app. If you didn't sign up, you can ignore this email.",
        html: authMailHtml("Confirm your email", "Tap the button to confirm your email for AFM On-Call, then go back to the app.", "Confirm my email", link, "If you didn't sign up, you can ignore this email.")});
      logger.info("verify email sent", {uid: tok.uid});
      return res.json({ok: true});
    }
    if (kind === "reset") {
      const email = addr(req.body.email);
      if (!email || !email.endsWith("@" + DOMAIN)) return res.status(400).json({ok: false, error: "domain"});
      if (!(await authMailAllowed("r_" + email))) return res.status(429).json({ok: false, error: "wait"});
      let link = null;
      try { link = await admin.auth().generatePasswordResetLink(email, {url: SITE}); } catch (e) { if (e.code !== "auth/user-not-found" && e.code !== "auth/email-not-found") throw e; }
      if (link) {
        await mailer().sendMail({from: {name: "AFM On-Call", address: SENDER}, to: email, subject: "Reset your AFM On-Call password",
          text: "Tap this link to choose a new password for AFM On-Call:\n" + link + "\n\nIf you didn't ask for this, you can ignore this email.",
          html: authMailHtml("Reset your password", "Tap the button to choose a new password for AFM On-Call.", "Choose a new password", link, "If you didn't ask for this, you can ignore this email.")});
      }
      logger.info("reset email", {sent: !!link});
      return res.json({ok: true});   // same answer either way, so nobody can probe which emails have accounts
    }
    return res.status(400).json({ok: false});
  } catch (e) {
    logger.error("authMail failed", {kind, err: String(e && e.message || e)});
    return res.status(500).json({ok: false, error: "server"});
  }
});

/* ---------- Personal calendar feed (webcal subscription) ----------
   GET /ics?t=<token> -> this person's on-call days as an iCalendar feed. The token is the
   private link stored in calfeed/{uid}. Days come from oncall/{areaId}, which the apps keep
   current for the whole schedule. Apple Calendar re-checks it every few hours. */
exports.ics = onRequest({timeoutSeconds: 30}, async (req, res) => {
  const t = String(req.query.t || "");
  if (!/^[a-f0-9]{32,64}$/.test(t)) return res.status(404).send("Not found");
  const q = await db.collection("calfeed").where("token", "==", t).limit(1).get();
  if (q.empty) return res.status(404).send("Not found");
  const uid = q.docs[0].id;
  const me = await db.doc("users/" + uid).get();
  if (!me.exists || !APPROVED.includes(me.get("role"))) return res.status(404).send("Not found");
  const [areas, users] = await Promise.all([db.collection("oncall").get(), db.collection("users").get()]);
  const name = {};
  users.forEach((u) => { name[u.id] = u.get("name") || ""; });
  const esc = (x) => String(x).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
  const ymd = (iso) => iso.replace(/-/g, "");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//AFM On-Call//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:On-Call", "X-WR-TIMEZONE:America/New_York", "REFRESH-INTERVAL;VALUE=DURATION:PT4H", "X-PUBLISHED-TTL:PT4H"];
  areas.forEach((a) => {
    const d = a.data() || {}, days = d.days || {}, area = d.name || "On call";
    const mine = Object.keys(days).filter((k) => (days[k] || []).includes(uid)).sort();
    let i = 0;
    while (i < mine.length) {
      let j = i;
      while (j + 1 < mine.length && mine[j + 1] === plusDays(mine[j], 1)) j++;
      const from = mine[i], to = mine[j], run = mine.slice(i, j + 1);
      const others = [...new Set(run.flatMap((k) => days[k] || []).filter((x) => x !== uid))].map((x) => name[x]).filter(Boolean);
      const desc = "On call for " + area + ", " + nice(from) + (from === to ? "" : " to " + nice(to)) + "." + (others.length ? " With " + others.join(" and ") + "." : "");
      L.push("BEGIN:VEVENT", "UID:oncall-" + a.id + "-" + from + "-" + uid + "@afm-oncall", "DTSTAMP:" + stamp,
        "DTSTART;VALUE=DATE:" + ymd(from), "DTEND;VALUE=DATE:" + ymd(plusDays(to, 1)),
        "SUMMARY:" + esc("ON CALL · " + area), "DESCRIPTION:" + esc(desc), "TRANSP:TRANSPARENT", "END:VEVENT");
      i = j + 1;
    }
  });
  L.push("END:VCALENDAR");
  res.set("Content-Type", "text/calendar; charset=utf-8");
  res.set("Cache-Control", "no-cache, max-age=0");
  return res.send(L.join("\r\n") + "\r\n");
});
