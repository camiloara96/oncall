// One-time admin jobs, run by .github/workflows/admin-tasks.yml with the deploy robot's access.
//  1. Delete the sample (test) data: sample people, their areas, requests and on-call lists.
//  2. Make sure Apple's reviewer account exists (appreview@allfloridamechanical.com) with its own
//     demo area that nobody else in the company sees.
//  3. Holidays: every area uses the handbook's six paid holidays (Jan 2027).
// Set TASKS to choose (e.g. "samples,reviewer,holidays"); the default is the latest one-time job.
const admin = require("firebase-admin");
const fs = require("fs");
admin.initializeApp({projectId: "afm-oncall"});
const db = admin.firestore(), auth = admin.auth();
const note = (m) => console.log("::notice::" + m);

async function wipeSamples() {
  const users = await db.collection("users").get();
  const sample = new Set(), names = {};
  users.forEach((u) => { names[u.id] = 1; if (u.get("sample") || /@sample\.test$/.test(u.get("email") || "")) sample.add(u.id); });
  const areas = await db.collection("areas").get(), gone = new Set();
  areas.forEach((a) => {
    const owner = a.get("owner"), data = a.get("data") || "";
    if (a.get("review")) return;
    if (sample.has(owner) || (!names[owner] && data.includes("(sample)"))) gone.add(a.id);
  });
  const reqs = await db.collection("requests").get(), reqGone = [];
  reqs.forEach((r) => {
    const d = r.get("data") || "";
    let j = {};
    try { j = JSON.parse(d); } catch (e) { /* keep */ }
    const hit = [j.area, j.toArea, j.fromArea].some((a) => gone.has(a)) || [...sample].some((u) => d.includes(u)) || sample.has(r.get("by"));
    if (hit) reqGone.push(r.ref);
  });
  const oc = await db.collection("oncall").get(), ocGone = [];
  oc.forEach((o) => { if (gone.has(o.id)) ocGone.push(o.ref); });
  const refs = [...[...sample].map((u) => db.doc("users/" + u)), ...[...gone].map((a) => db.doc("areas/" + a)), ...reqGone, ...ocGone,
    ...[...sample].map((u) => db.doc("devices/" + u)), ...[...sample].map((u) => db.doc("seen/" + u))];
  for (let i = 0; i < refs.length; i += 400) { const b = db.batch(); refs.slice(i, i + 400).forEach((r) => b.delete(r)); await b.commit(); }
  // Sign-in accounts made for sample people (@sample.test)
  let authGone = 0, page;
  do {
    const res = await auth.listUsers(1000, page);
    const del = res.users.filter((u) => /@sample\.test$/i.test(u.email || "")).map((u) => u.uid);
    if (del.length) { await auth.deleteUsers(del); authGone += del.length; }
    page = res.pageToken;
  } while (page);
  note(`Sample data deleted: ${sample.size} people, ${gone.size} areas, ${reqGone.length} requests, ${ocGone.length} on-call lists, ${authGone} sign-ins.`);
}

async function reviewer() {
  const pw = process.env.REVIEW_PASSWORD || "";
  if (pw.length < 8) { note("Reviewer account skipped: add the REVIEW_PASSWORD repo secret (8+ characters), then run this again."); return; }
  const email = "appreview@allfloridamechanical.com", phone = "+12395550199";
  let u;
  try { u = await auth.getUserByEmail(email); u = await auth.updateUser(u.uid, {password: pw, emailVerified: true, phoneNumber: phone, displayName: "App Review", disabled: false}); }
  catch (e) {
    if (e.code !== "auth/user-not-found") throw e;
    u = await auth.createUser({email, password: pw, emailVerified: true, phoneNumber: phone, displayName: "App Review"});
  }
  const now = new Date().toISOString();
  const ref = db.doc("users/" + u.uid), cur = await ref.get();
  await ref.set({name: "App Review", email, role: "supervisor", want: "supervisor", phone: "2395550199", review: true, createdAt: cur.exists ? (cur.get("createdAt") || now) : now}, {merge: true});
  const aref = db.doc("areas/review-demo");
  if (!(await aref.get()).exists) {
    const tpl = JSON.parse(fs.readFileSync(__dirname + "/demo-area.json", "utf8")).data;
    await aref.set({owner: u.uid, review: true, data: tpl.split("__UID__").join(u.uid)});
    note("Reviewer demo area created.");
  }
  note("Reviewer account ready: " + email + " (password = the REVIEW_PASSWORD secret).");
}

// Employee Handbook 3.2: New Year's Day, Memorial Day, Independence Day, Labor Day, Thanksgiving Day, Christmas Day.
const PAID = ["newyear", "memorial", "july4", "labor", "thanksgiving", "xmas"];
const ALL = ["newyear", "mlk", "presidents", "easter", "memorial", "juneteenth", "july4", "labor", "columbus", "veterans", "thanksgiving", "dayafter", "xmaseve", "xmas", "nye"];
async function holidays() {
  const areas = await db.collection("areas").get();
  let changed = 0, same = 0;
  for (const a of areas.docs) {
    if (a.get("review")) continue;
    let b;
    try { b = JSON.parse(a.get("data") || ""); } catch (e) { continue; }
    if (!b || !b.s) continue;
    const hol = b.s.hol || {}, want = {};
    ALL.forEach((k) => { want[k] = PAID.includes(k); });
    if (ALL.every((k) => hol[k] === want[k])) { same++; continue; }
    Object.assign(hol, want); b.s.hol = hol; b.rev = (b.rev || 0) + 1;
    await a.ref.update({data: JSON.stringify(b)});
    changed++;
    note(`Holidays set to the six paid ones: ${(b.s.area || "").trim() || a.id}`);
  }
  note(`Holidays: ${changed} area(s) updated, ${same} already matched.`);
}

const TASKS = (process.env.TASKS || "holidays").split(",");
(async () => {
  if (TASKS.includes("samples")) await wipeSamples();
  if (TASKS.includes("reviewer")) await reviewer();
  if (TASKS.includes("holidays")) await holidays();
})().catch((e) => { console.log("::error::" + (e && e.message || e)); process.exit(1); });
