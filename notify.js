// Vercel Serverless Function: নতুন রক্তের অনুরোধ এলে মানানসই গ্রুপের দাতাদের নোটিফিকেশন পাঠায়
const admin = require("firebase-admin");

if (!admin.apps.length) {
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
}
const db = admin.firestore();

// রোগীর গ্রুপ -> যেসব গ্রুপের দাতা রক্ত দিতে পারবেন
const DONORS_FOR = {
  "A+": ["A+", "A-", "O+", "O-"], "A-": ["A-", "O-"],
  "B+": ["B+", "B-", "O+", "O-"], "B-": ["B-", "O-"],
  "O+": ["O+", "O-"], "O-": ["O-"],
  "AB+": ["A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"], "AB-": ["AB-", "A-", "B-", "O-"],
};

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  try {
    const { id, force } = req.body || {};
    if (!id || typeof id !== "string") return res.status(400).json({ error: "id দরকার" });

    // অ্যাডমিনের জোর করে পাঠানো (আবার নোটিফাই) — লগইন টোকেন যাচাই
    let forced = false;
    if (force) {
      const tok = (req.headers.authorization || "").replace("Bearer ", "");
      const dec = await admin.auth().verifyIdToken(tok).catch(() => null);
      const a = dec && (await db.collection("admins").doc(dec.uid).get());
      if (!a || !a.exists) return res.status(403).json({ error: "অনুমতি নেই" });
      forced = true;
    }

    // অ্যাডমিনের ঠিক করা নোটিফিকেশন পদ্ধতি: auto / manual / off
    const st = (await db.collection("settings").doc("site").get()).data() || {};
    const mode = st.notifyMode || "auto";
    if (mode === "off") return res.json({ ok: true, sent: 0, skipped: "off" });
    if ((!forced || req.body.auto) && mode !== "auto") return res.json({ ok: true, sent: 0, skipped: "manual" });

    const ref = db.collection("requests").doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: "অনুরোধ পাওয়া যায়নি" });
    const r = snap.data();
    if (r.status !== "open") return res.json({ ok: true, sent: 0, skipped: "closed" });

    if (!forced) {
      // নতুন অনুরোধ ছাড়া কিছু নয়, আর একবারের বেশি নয়
      const created = r.createdAt?.toMillis?.() || 0;
      if (Date.now() - created > 15 * 60 * 1000) return res.json({ ok: true, sent: 0, skipped: "old" });
      // স্প্যাম ঠেকাতে (দাবি করার *আগেই* যাচাই, যাতে আটকে গেলে অনুরোধটা "পাঠানো হয়ে গেছে" চিহ্নিত না হয়
      // এবং অ্যাডমিন 🔔 দিয়ে হাতে পাঠাতে পারেন): ঘণ্টায় সর্বোচ্চ ৩০টি, একই নম্বর থেকে সর্বোচ্চ ৩টি
      const recent = await db.collection("requests").where("notifiedAt", ">", new Date(Date.now() - 3600e3)).get();
      const samePhone = recent.docs.filter((d) => d.data().phone === r.phone).length;
      if (recent.size >= 30 || samePhone >= 3) return res.status(429).json({ error: "অনেক বেশি অনুরোধ" });
      const claimed = await db.runTransaction(async (t) => {
        const s = await t.get(ref);
        if (s.data().notified) return false;
        t.update(ref, { notified: true, notifiedAt: admin.firestore.FieldValue.serverTimestamp() });
        return true;
      });
      if (!claimed) return res.json({ ok: true, sent: 0, skipped: "done" });
    } else {
      await ref.update({ notified: true, notifiedAt: admin.firestore.FieldValue.serverTimestamp() });
    }

    const groups = DONORS_FOR[r.bg];
    if (!groups) return res.json({ ok: true, sent: 0 });
    const ts = await db.collection("tokens").where("bg", "in", groups).get();
    // দাতা তালিকার শেষ রক্তদানের তারিখ (মোবাইল নম্বর মিলিয়ে)
    const ds = await db.collection("donors").where("approved", "==", true).get();
    const last = {};
    ds.docs.forEach((d) => { const x = d.data(); if (x.phone && x.last) last[x.phone] = x.last; });
    const hay = `${r.area || ""} ${r.hospital || ""}`.toLowerCase();
    const tokens = ts.docs.filter((d) => {
      const t = d.data();
      // শেষ রক্তদানের ৯০ দিন পার না হলে নোটিফিকেশন নয়
      if (t.phone && last[t.phone] && (Date.now() - new Date(last[t.phone])) / 864e5 < 90) return false;
      // "শুধু আমার এলাকা" চাইলে এলাকা না মিললে নয়
      if (t.onlyArea && t.area && !hay.includes(t.area.toLowerCase())) return false;
      return true;
    }).map((d) => d.id);
    if (!tokens.length) return res.json({ ok: true, sent: 0 });

    const site = process.env.SITE_URL || `https://${req.headers.host}`;
    const msg = {
      notification: { title: `🆘 জরুরি রক্ত দরকার: ${r.bg}`, body: `${r.patient} · ${r.hospital} · ${r.bags || 1} ব্যাগ` },
      webpush: { notification: { icon: `${site}/logo.png` }, fcmOptions: { link: `${site}/#home` } },
    };
    let sent = 0; const dead = [];
    for (let i = 0; i < tokens.length; i += 500) {
      const chunk = tokens.slice(i, i + 500);
      const resp = await admin.messaging().sendEachForMulticast({ ...msg, tokens: chunk });
      sent += resp.successCount;
      resp.responses.forEach((x, j) => {
        const c = x.error?.code;
        if (c === "messaging/registration-token-not-registered" || c === "messaging/invalid-registration-token") dead.push(chunk[j]);
      });
    }
    await Promise.all(dead.map((t) => db.collection("tokens").doc(t).delete()));
    return res.json({ ok: true, sent });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "সার্ভার ত্রুটি" });
  }
};
