// Go Earn Vehari — standalone frontend (Phase 1 Core + Phase 2 Poster/Admin
// + Phase 3 Payments/FCM/AdSense/auto-logout)
// Vanilla JS SPA, no build step. Browser talks to Firebase Auth + Firestore
// directly; Firestore Rules (published) are the protection. Server API is
// used for /api/record-referral and Phase 2 settlements
// (/api/poster-settle, /api/staff-review, /api/upgrade-bonus-settle).
//
// Extension points:
//   Phase 2: poster Post a Task / My Jobs / review + admin queues, users,
//            settings, templates, employee role — add tabs + sheets here,
//            settlements via new /api/* endpoints (see server.js).
//   Phase 3 (done): gateway (Binance Pay/Easypaisa) + USDT on-chain deposit,
//            USDT auto-withdraw, FCM token (users.fcmToken), AdSense slots,
//            auto-logout. Server endpoints: /api/config, /api/gateway/*,
//            /api/usdt/*, /api/push/announcement. No secrets in client code:
//            gateway keys / hot-wallet private key live only in server .env.

(function () {
  "use strict";

  firebase.initializeApp(window.FIREBASE_CONFIG);
  const auth = firebase.auth();
  const db = firebase.firestore();
  const TS = () => firebase.firestore.FieldValue.serverTimestamp();

  // ------------------------------------------------------------------ state
  const S = {
    user: null,          // Firebase Auth user
    profile: null,       // users/{uid} document
    settings: {
      minWithdrawal: 1, upgradeFee: 1, referralBonus: 1,
      autoApproveHours: 24, autoLogoutMinutes: 0,
      // Phase 3 (settings/app; secrets are server .env only, never here)
      pkrRate: 0, usdtNetwork: "bep20", usdtReceivingAddress: "",
      usdtHotWalletAddress: "", usdtAutoWithdrawMin: 1,
      fcmVapidKey: "", adsensePublisherId: "", adsenseSlotId: "",
    },
    // GET /api/config flags; all false until the server answers.
    serverConfig: {
      binancePayConfigured: false, easypaisaConfigured: false,
      binancePayTestMode: false, easypaisaTestMode: false,
      usdtAutoWithdrawConfigured: false, serviceAccountConfigured: false,
    },
    // Phase 3 wallet drafts (survive re-renders while busy)
    gatewayChoice: "binance-pay", // binance-pay | easypaisa
    autoDepDraft: { amount: "", phone: "" },
    gatewayPending: null, // {paymentId,gateway,amountUsd,amountPkr,checkoutUrl,qrContent,instructions}
    gatewayMessage: "",
    usdtDepDraft: { txid: "", amount: "" },
    wdDraft: { method: "Easypaisa", account: "", amount: "" },
    tasks: [],
    mySubmissions: [],
    deposits: [],
    withdraws: [],
    upgrades: [],
    referrals: [],       // referrals where referrerUid == me
    notifications: [],
    tab: "home",         // home | tasks | wallet | team | admin
    authMode: "login",   // login | signup | forgot
    menuOpen: false,
    sheet: null,         // { type: 'proof'|'deposit'|'withdraw'|'upgrade-first', taskId? }
    categoryFilter: "all",
    storeCategory: "all",
    submissionFilter: "all",
    teamFilter: "all",   // all | upgraded | not-upgraded
    teamSearch: "",
    // Phase 2
    page: null,            // {name:'post-form'|'my-jobs'|'templates'|'poster-review'}
    draft: null,           // post/template form draft (survives re-renders)
    templates: [],
    templatesContext: "poster",
    templateSearch: "",
    templateSort: "updated",
    posterSubmissions: [],
    posterReviewFilter: "pending",
    jobsKind: "poster",
    jobStatusFilter: "all",
    jobCategoryFilter: "all",
    jobSearch: "",
    jobSort: "newest",
    adminSection: "review", // review|post|jobs|templates|proofs|users|settings|announcement
    staff: { submissions: [], deposits: [], withdraws: [], users: [] },
    staffLoaded: false,
    staffToastShown: false,
    staffSubFilter: "pending",
    staffDepFilter: "pending",
    staffWdFilter: "pending",
    allSubsFilter: "all",
    usersFilter: "all",
    usersSearch: "",
    loading: true,
    busy: false,
    error: "",
    notice: "",
  };

  const $app = document.getElementById("app");

  // ---------------------------------------------------------------- helpers
  const esc = (v) =>
    String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const money = (n) => {
    const v = Number(n) || 0;
    return "$" + (Number.isInteger(v) ? String(v) : v.toFixed(2));
  };
  const fmtDate = (v) => {
    if (!v) return "";
    let d = null;
    if (typeof v.toDate === "function") d = v.toDate();
    else if (typeof v === "number") d = new Date(v);
    else if (typeof v === "string") d = new Date(v);
    else if (v.seconds) d = new Date(v.seconds * 1000);
    if (!d || isNaN(d)) return "";
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }) +
      " · " + d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  };
  const tsValue = (v) => {
    if (!v) return 0;
    if (typeof v.toMillis === "function") return v.toMillis();
    if (typeof v === "number") return v;
    if (v.seconds) return v.seconds * 1000;
    const t = Date.parse(v);
    return isNaN(t) ? 0 : t;
  };
  const byNewest = (a, b) => tsValue(b.createdAt) - tsValue(a.createdAt);
  const statusPill = (status) => {
    const s = String(status || "pending").toLowerCase();
    const label = s.charAt(0).toUpperCase() + s.slice(1);
    return '<span class="pill ' + esc(s) + '">' + esc(label) + "</span>";
  };

  let toastTimer = null;
  function toast(msg) {
    document.querySelectorAll(".toast").forEach((el) => el.remove());
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    document.body.appendChild(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), 3400);
  }

  // Theme (dark mode choice saved on device; light is default)
  function applyTheme() {
    const saved = localStorage.getItem("gev-theme");
    document.documentElement.dataset.theme = saved === "dark" ? "dark" : "light";
  }
  applyTheme();
  const isDark = () => document.documentElement.dataset.theme === "dark";

  // ------------------------------------------------------------- task utils
  const CATEGORIES = [
    ["sign-up", "Sign Up"], ["app-install", "App Install"], ["cashback", "Cashback"],
    ["social-media", "Social Media"], ["other", "Other"],
  ];
  const CATEGORY_ALIASES = {
    "app-signup": "sign-up", "app signup": "sign-up", "sign up": "sign-up",
    "signup": "sign-up", "sign-up": "sign-up",
    "app install": "app-install", "app-install": "app-install",
    "cashback": "cashback",
    "social media": "social-media", "social-media": "social-media",
    "other": "other",
  };
  const normalizeCategory = (c) =>
    CATEGORY_ALIASES[String(c || "").trim().toLowerCase()] || "other";
  const taskCategory = (t) => normalizeCategory(t && t.category);
  const categoryLabel = (c) => {
    const f = CATEGORIES.find(([v]) => v === normalizeCategory(c));
    return f ? f[1] : "Other";
  };
  const categoryOptionsHtml = (sel) => CATEGORIES.map(([v, l]) =>
    '<option value="' + v + '"' + (normalizeCategory(sel) === v ? " selected" : "") + ">" + l + "</option>"
  ).join("");
  const categoryChipsHtml = (kind, list, current) => {
    const cc = { all: list.length };
    CATEGORIES.forEach(([v]) => { cc[v] = 0; });
    list.forEach((t) => { cc[taskCategory(t)]++; });
    return chipsHtml(kind,
      [["all", "All", cc.all]].concat(CATEGORIES.map(([v, l]) => [v, l, cc[v]])), current);
  };
  const CLOSED_STATUSES = ["closed", "finished", "completed", "hidden", "paused", "deleted", "blocked", "declined"];
  const isLiveTask = (t) =>
    t.active !== false && !CLOSED_STATUSES.includes(String(t.status || "active").toLowerCase());
  const workerCount = (t) => Number(t.workerCount || t.workersNeeded || t.workers || 0) || 0;
  const approvedCount = (t) =>
    Number(t.approvedCount ?? t.completedCount ?? t.approvedWorkers ?? t.slotsTaken ?? NaN);
  function slotsText(t) {
    const total = workerCount(t);
    if (!total) return "";
    const approved = approvedCount(t);
    if (Number.isFinite(approved)) {
      return total + " workers · " + money(t.reward) + " each · " +
        Math.max(0, total - approved) + "/" + total + " slots left";
    }
    return total + " workers · " + money(t.reward) + " each";
  }
  const taskSteps = (t) => (Array.isArray(t.taskSteps) ? t.taskSteps : Array.isArray(t.steps) ? t.steps : []);
  // Proof requirements: [{label, type:'screenshot'|'text', required}]
  function proofRequirements(t) {
    const raw = t.proofs || t.proofRequirements || t.requiredProofs;
    if (Array.isArray(raw) && raw.length) {
      return raw.map((p, i) => ({
        label: p.label || p.title || p.name || ("Proof " + (i + 1)),
        type: String(p.type || "screenshot").toLowerCase() === "text" ? "text" : "screenshot",
        required: p.required !== false,
      }));
    }
    const pt = String(t.proofType || "screenshot").toLowerCase();
    if (pt === "text") return [{ label: "Proof 1", type: "text", required: true }];
    if (pt === "both")
      return [
        { label: "Proof 1", type: "screenshot", required: true },
        { label: "Proof 2", type: "text", required: true },
      ];
    return [
      { label: "Proof 1", type: "screenshot", required: true },
      { label: "Proof 2", type: "text", required: false },
    ];
  }
  const mySubsForTask = (taskId) => S.mySubmissions.filter((s) => s.taskId === taskId);
  const positionsTaken = (taskId) =>
    mySubsForTask(taskId).filter((s) => ["pending", "approved"].includes(String(s.status).toLowerCase())).length;

  // -------------------------------------------------------------- data load
  async function safeGet(promise, fallback) {
    try { return await promise; } catch (err) { console.warn(err); return fallback; }
  }
  const docsOf = (snap) => (snap ? snap.docs.map((d) => ({ id: d.id, ...d.data() })) : []);

  async function loadProfile(uid) {
    const snap = await db.collection("users").doc(uid).get();
    return snap.exists ? { id: snap.id, ...snap.data() } : null;
  }

  async function loadAll() {
    const uid = S.user.uid;
    const [, profile, settingsSnap, tasks, subs, deposits, withdraws, upgrades, referrals, notifMine, notifAll] =
      await Promise.all([
        loadServerConfig(),
        safeGet(loadProfile(uid), null),
        safeGet(db.collection("settings").doc("app").get(), null),
        safeGet(db.collection("tasks").get(), null),
        safeGet(db.collection("task_submissions").where("uid", "==", uid).get(), null),
        safeGet(db.collection("deposits").where("uid", "==", uid).get(), null),
        safeGet(db.collection("withdraws").where("uid", "==", uid).get(), null),
        safeGet(db.collection("upgrades").where("uid", "==", uid).get(), null),
        safeGet(db.collection("referrals").where("referrerUid", "==", uid).get(), null),
        safeGet(db.collection("notifications").where("uid", "==", uid).get(), null),
        safeGet(db.collection("notifications").where("uid", "==", "").get(), null),
      ]);
    if (profile) S.profile = profile;
    if (settingsSnap && settingsSnap.exists) {
      const s = settingsSnap.data();
      S.settings = {
        ...s,
        minWithdrawal: typeof s.minWithdrawal === "number" ? s.minWithdrawal : 1,
        upgradeFee: typeof s.upgradeFee === "number" ? s.upgradeFee : 1,
        referralBonus: typeof s.referralBonus === "number" ? s.referralBonus : 1,
        autoApproveHours: typeof s.autoApproveHours === "number" ? s.autoApproveHours : 24,
        autoLogoutMinutes: typeof s.autoLogoutMinutes === "number" ? s.autoLogoutMinutes : 0,
        pkrRate: typeof s.pkrRate === "number" ? s.pkrRate : 0,
        usdtNetwork: s.usdtNetwork === "trc20" ? "trc20" : "bep20",
        usdtReceivingAddress: typeof s.usdtReceivingAddress === "string" ? s.usdtReceivingAddress : "",
        usdtHotWalletAddress: typeof s.usdtHotWalletAddress === "string" ? s.usdtHotWalletAddress : "",
        usdtAutoWithdrawMin: typeof s.usdtAutoWithdrawMin === "number" ? s.usdtAutoWithdrawMin : 1,
        fcmVapidKey: typeof s.fcmVapidKey === "string" ? s.fcmVapidKey : "",
        adsensePublisherId: typeof s.adsensePublisherId === "string" ? s.adsensePublisherId : "",
        adsenseSlotId: typeof s.adsenseSlotId === "string" ? s.adsenseSlotId : "",
      };
    }
    S.tasks = docsOf(tasks);
    S.mySubmissions = docsOf(subs).sort(byNewest);
    S.deposits = docsOf(deposits).sort(byNewest);
    S.withdraws = docsOf(withdraws).sort(byNewest);
    S.upgrades = docsOf(upgrades).sort(byNewest);
    S.referrals = docsOf(referrals).sort(byNewest);
    S.notifications = [...docsOf(notifMine), ...docsOf(notifAll)].sort(byNewest);
    // Phase 2 data: own templates, poster-review submissions, staff queues.
    S.templates = docsOf(await safeGet(
      db.collection("job_templates").where("ownerUid", "==", uid).get(), null)).sort(byNewest);
    await loadPosterSubmissions();
    if (S.profile && (S.profile.isAdmin || S.profile.isEmployee)) {
      await loadStaffData();
    } else {
      S.staff = { submissions: [], deposits: [], withdraws: [], users: [] };
      S.staffLoaded = false;
    }
    // Phase 3: settings (re)loaded — re-arm auto-logout, register FCM token.
    armAutoLogout();
    initFcm();
  }

  function genReferralCode() {
    const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 8; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return code;
  }

  async function ensureProfile(user, name, referredByCode) {
    let profile = await loadProfile(user.uid);
    if (!profile) {
      const doc = {
        name: name || (user.email || "").split("@")[0],
        email: user.email || "",
        referralCode: genReferralCode(),
        referredBy: referredByCode || "",
        mainBalance: 0,
        upgradeStatus: false,
        isAdmin: false,
        isEmployee: false,
        fcmToken: "",
        createdAt: TS(),
      };
      await db.collection("users").doc(user.uid).set(doc);
      profile = { id: user.uid, ...doc };
    }
    S.profile = profile;
    return profile;
  }

  async function recordReferral(code) {
    // Server resolves the code + creates the pending sign-up record.
    // Non-fatal: account works even if the server env is not set yet.
    try {
      const token = await S.user.getIdToken();
      const res = await fetch("/api/record-referral", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ referralCode: code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) console.warn("record-referral:", data.error || res.status);
      return data;
    } catch (err) {
      console.warn("record-referral failed:", err);
      return null;
    }
  }

  // ------------------------------------------------------------------- auth
  const refFromUrl = () => new URLSearchParams(location.search).get("ref") || "";

  async function handleAuthSubmit(ev) {
    ev.preventDefault();
    if (S.busy) return;
    S.error = ""; S.notice = "";
    const email = (document.getElementById("auth-email") || {}).value?.trim() || "";
    S.lastEmail = email;
    const password = (document.getElementById("auth-password") || {}).value || "";
    S.busy = true; render();
    try {
      if (S.authMode === "forgot") {
        await auth.sendPasswordResetEmail(email);
        S.notice = "Password reset email bhej diya hai — inbox check karo.";
        S.authMode = "login";
      } else if (S.authMode === "signup") {
        const name = (document.getElementById("auth-name") || {}).value?.trim() || "";
        const ref = (document.getElementById("auth-ref") || {}).value?.trim() || "";
        const cred = await auth.createUserWithEmailAndPassword(email, password);
        S.user = cred.user;
        await ensureProfile(cred.user, name, ref);
        if (ref) await recordReferral(ref);
        await loadAll();
        toast("Account ban gaya — welcome!");
      } else {
        const cred = await auth.signInWithEmailAndPassword(email, password);
        S.user = cred.user;
        await ensureProfile(cred.user, "", "");
        await loadAll();
      }
    } catch (err) {
      S.error = friendlyAuthError(err);
    } finally {
      S.busy = false;
      render();
    }
  }

  function friendlyAuthError(err) {
    const code = (err && err.code) || "";
    if (code.includes("email-already-in-use")) return "Ye email pehle se registered hai — login karo.";
    if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found"))
      return "Email ya password ghalat hai.";
    if (code.includes("weak-password")) return "Password kam az kam 6 characters ka rakho.";
    if (code.includes("invalid-email")) return "Email theek likho.";
    if (code.includes("network")) return "Internet connection check karo.";
    if (code.includes("unauthorized-domain"))
      return "Ye domain Firebase mein authorized nahi hai — deploy par domain authorize karna hoga.";
    return (err && err.message) || "Kuch ghalat ho gaya, dobara try karo.";
  }

  // --------------------------------------------------------------- upgrade
  // Double-charge guard (2026-12-08 bug): re-read the LIVE users document
  // and the create-only upgrades record inside one transaction before any
  // fee is deducted. Already upgraded => refused, no charge.
  async function doUpgrade() {
    if (S.busy) return;
    const fee = S.settings.upgradeFee;
    const uid = S.user.uid;
    S.busy = true; render();
    try {
      await db.runTransaction(async (tx) => {
        const userRef = db.collection("users").doc(uid);
        const recordRef = db.collection("upgrades").doc("mainBalance_" + uid);
        const [userSnap, recordSnap] = await Promise.all([tx.get(userRef), tx.get(recordRef)]);
        if (!userSnap.exists) throw new Error("Profile nahi mila.");
        const me = userSnap.data();
        if (me.upgradeStatus === true || recordSnap.exists) {
          throw new Error("ALREADY_UPGRADED");
        }
        const balance = Number(me.mainBalance) || 0;
        if (balance < fee) {
          throw new Error("Balance kam hai — upgrade ke liye " + money(fee) + " chahiye, balance " + money(balance) + " hai.");
        }
        tx.update(userRef, { mainBalance: balance - fee, upgradeStatus: true, updatedAt: TS() });
        tx.set(recordRef, {
          uid, amount: fee, method: "mainBalance", status: "approved", createdAt: TS(),
        });
      });
      // Own notification (best-effort). Referrer bonus is settled by the
      // server endpoint below; it is NOT paid from the browser.
      await safeGet(db.collection("notifications").add({
        uid, title: "Account upgraded",
        message: "Congratulations! " + money(fee) + " was deducted from your main balance and your account is now upgraded — you can withdraw too.",
        read: false, createdAt: TS(),
      }), null);
      toast("Account upgraded ★");
      // Best-effort referrer bonus settlement; 503/errors are non-fatal.
      try {
        const bonus = await apiPost("/api/upgrade-bonus-settle", {});
        if (bonus && bonus.paid) {
          toast("Account upgraded ★ — referrer ko " + money(bonus.amount || S.settings.referralBonus) + " bonus bhi mil gaya.");
        }
      } catch (err) {
        console.warn("upgrade-bonus-settle:", err && err.message);
      }
      await loadAll();
    } catch (err) {
      if (err && err.message === "ALREADY_UPGRADED") {
        toast("Account pehle se upgraded hai — koi charge nahi hua.");
        await loadAll();
      } else {
        toast((err && err.message) || "Upgrade nahi ho saka.");
      }
    } finally {
      S.busy = false;
      render();
    }
  }

  // ------------------------------------------------------------------ views
  const liveTasks = () => S.tasks.filter(isLiveTask);
  const signupReferrals = () =>
    S.referrals.filter((r) => !r.kind || r.kind === "signup");

  function chipsHtml(kind, options, active) {
    return '<div class="chips">' + options.map(([value, label, count]) =>
      '<button type="button" class="chip' + (active === value ? " active" : "") +
      '" data-action="chip" data-kind="' + kind + '" data-value="' + esc(value) + '">' +
      esc(label) + (count != null ? " (" + count + ")" : "") + "</button>"
    ).join("") + "</div>";
  }

  function taskCardHtml(t) {
    const steps = taskSteps(t);
    const maxPos = Number(t.maxPos) || 1;
    const taken = positionsTaken(t.id);
    const maxed = taken >= maxPos;
    return '<article class="card task-card" data-action="open-task" data-id="' + esc(t.id) +
      '" role="button" tabindex="0" aria-label="' + esc((t.title || "Task") + " — submit proof") + '">' +
      '<div class="row spread" style="align-items:flex-start"><h3 class="task-title">' +
      esc(t.title || "Task") + '</h3>' +
      '<span class="reward">+' + money(t.reward) + "</span></div>" +
      (t.description ? '<p class="muted small" style="margin:6px 0">' + esc(t.description) + "</p>" : "") +
      '<div class="row wrap" style="margin-top:6px">' +
        '<span class="badge">' + categoryLabel(taskCategory(t)) + "</span>" +
        (slotsText(t) ? '<span class="small muted">' + esc(slotsText(t)) + "</span>" : "") +
        (taken > 0 ? '<span class="small muted">Your positions: ' + taken + "/" + maxPos + "</span>" : "") +
      "</div>" +
      (steps.length
        ? '<ol class="steps small">' + steps.map((s) => "<li>" + esc(s) + "</li>").join("") + "</ol>"
        : "") +
      '<div class="task-open-hint">' +
        (maxed ? "Positions puri ho chuki hain (" + maxPos + ")" : "Tap karo — proof submit karo ›") +
      "</div>" +
      "</article>";
  }

  function upgradeCardHtml() {
    const p = S.profile || {};
    if (p.upgradeStatus) {
      const records = S.upgrades.map((u) =>
        '<div class="row spread" style="padding:8px 0;border-top:1px solid var(--border)">' +
          "<span>" + money(u.amount) + " · " + esc(u.method || "") +
          '<div class="small muted">' + esc(fmtDate(u.createdAt)) + "</div></span>" +
          statusPill(u.status || "approved") +
        "</div>").join("");
      return '<section class="card"><div class="row spread"><h2>Upgrade Account</h2>' +
        '<span class="badge upgraded">★ Upgraded</span></div>' +
        '<p class="muted small">Your account is upgraded — benefit: <strong>Higher-reward tasks</strong></p>' +
        records + "</section>";
    }
    return '<section class="card"><h2>Upgrade Account</h2>' +
      '<p class="muted small">Upgrade fee ' + money(S.settings.upgradeFee) +
      " main balance se kategi. Upgraded account se withdrawal ho sakti hai.</p>" +
      '<button class="btn block" data-action="upgrade" ' + (S.busy ? "disabled" : "") +
      ">Upgrade — " + money(S.settings.upgradeFee) + "</button></section>";
  }

  function homeView() {
    const p = S.profile || {};
    const done = S.mySubmissions.filter((s) => String(s.status).toLowerCase() === "approved").length;
    const pending = S.mySubmissions.filter((s) => String(s.status).toLowerCase() === "pending").length;
    const todays = liveTasks().slice(0, 5);
    const notifs = S.notifications.slice(0, 10).map((n) =>
      '<article class="card" data-action="notif" data-id="' + esc(n.id) + '" data-own="' + (n.uid === S.user.uid ? "1" : "") + '">' +
        '<div class="row spread"><strong>' + esc(n.title || "Notification") + "</strong>" +
        (n.read ? "" : '<span class="unread-dot"></span>') + "</div>" +
        (n.message ? '<p class="muted small" style="margin:6px 0">' + esc(n.message) + "</p>" : "") +
        '<div class="small muted">' + esc(fmtDate(n.createdAt)) + "</div></article>"
    ).join("");
    return (
      '<section class="card balance-card"><div class="muted small">Main balance</div>' +
        '<div class="balance-amount">' + money(p.mainBalance) + "</div>" +
        '<div class="row spread"><span>' + esc(p.name || "") + "</span>" +
        '<span class="row wrap">' +
        (p.isEmployee ? '<span class="badge">Employee</span>' : "") +
        (p.upgradeStatus ? '<span class="badge upgraded">★ Upgraded</span>' : "") +
        "</span></div></section>" +
      '<section class="stats">' +
        '<div class="card stat"><div class="num">' + done + '</div><div class="lbl">Tasks done</div></div>' +
        '<div class="card stat"><div class="num">' + pending + '</div><div class="lbl">Pending</div></div>' +
        '<div class="card stat"><button type="button" data-action="go" data-tab="team">' +
          '<div class="num">' + signupReferrals().length + '</div><div class="lbl">Referrals</div></button></div>' +
      "</section>" +
      upgradeCardHtml() +
      storeEntryCardHtml() +
      adsenseHtml() +
      '<section><div class="row spread"><h2 style="margin:0">Today\'s tasks</h2>' +
        '<button class="link" data-action="go" data-tab="tasks">See all</button></div>' +
        '<div class="list" style="margin-top:10px">' +
        (todays.length ? todays.map(taskCardHtml).join("") : '<div class="card empty">Abhi koi live task nahi hai.</div>') +
        "</div></section>" +
      '<section><h2 style="margin:0 0 10px">Notifications</h2><div class="list">' +
        (notifs || '<div class="card empty">Koi notification nahi.</div>') + "</div></section>"
    );
  }

  function tasksView() {
    const live = liveTasks();
    const shown = live.filter((t) => S.categoryFilter === "all" || taskCategory(t) === S.categoryFilter);
    const subCounts = { all: S.mySubmissions.length, pending: 0, approved: 0, rejected: 0 };
    S.mySubmissions.forEach((s) => {
      const k = String(s.status || "").toLowerCase();
      if (k in subCounts) subCounts[k]++;
    });
    const shownSubs = S.mySubmissions.filter(
      (s) => S.submissionFilter === "all" || String(s.status).toLowerCase() === S.submissionFilter
    );
    const subsHtml = shownSubs.map((s) => {
      const task = S.tasks.find((t) => t.id === s.taskId);
      return '<article class="card"><div class="row spread"><strong>' +
        esc(s.taskTitle || (task && task.title) || "Task") + "</strong>" + statusPill(s.status) + "</div>" +
        '<div class="small muted">' + esc(fmtDate(s.createdAt)) +
        (s.reward != null ? " · " + money(s.reward) : "") + "</div>" +
        (s.screenshotUrl ? '<img class="thumb" alt="Proof screenshot" src="' + esc(s.screenshotUrl) + '" />' : "") +
        (s.textProof ? '<p class="small" style="margin:8px 0 0">' + esc(s.textProof) + "</p>" : "") +
        "</article>";
    }).join("");
    return (
      '<section class="action-row">' +
        '<button class="btn" data-action="open-post" data-kind="poster">+ Post a Task</button>' +
        '<button class="btn secondary" data-action="open-my-jobs" data-kind="poster">My Jobs</button>' +
        '<button class="btn secondary" data-action="open-templates" data-context="poster">My Templates</button>' +
        '<button class="btn ghost" data-action="open-poster-review">Review submissions</button>' +
      "</section>" +
      "<section>" + categoryChipsHtml("category", live, S.categoryFilter) + "</section>" +
      adsenseHtml() +
      '<section class="list">' +
        (shown.length ? shown.map(taskCardHtml).join("") : '<div class="card empty">Is category mein koi live task nahi.</div>') +
      "</section>" +
      '<section><h2 style="margin:0 0 10px">My submissions</h2>' +
        chipsHtml("submission", [
          ["all", "All", subCounts.all],
          ["pending", "Pending", subCounts.pending],
          ["approved", "Approved", subCounts.approved],
          ["rejected", "Rejected", subCounts.rejected],
        ], S.submissionFilter) +
        '<div class="list" style="margin-top:10px">' +
        (subsHtml || '<div class="card empty">No ' + esc(S.submissionFilter === "all" ? "" : S.submissionFilter + " ") + "submissions.</div>") +
        "</div></section>"
    );
  }

  // ------------------------------------------------------------ proof sheet
  // SproutGigs-style submit page: expected steps, required proofs,
  // then numbered proof inputs. Submission logic unchanged.
  function sgHead(text) {
    return '<h3 class="sg-head"><span class="q-badge" aria-hidden="true">?</span>' + esc(text) + "</h3>";
  }
  function proofSheetHtml(task) {
    const reqs = proofRequirements(task);
    const fields = reqs.map((r, i) => {
      const head = '<p class="proof-item-head">' + (i + 1) + ". " + esc(r.label) +
        " — " + (r.type === "screenshot" ? "Screenshot" : "Text") +
        (r.required ? " *" : " (optional)") + "</p>";
      if (r.type === "screenshot") {
        return '<div class="proof-item">' + head +
          '<p class="hint">Upload a screenshot (max 2MB, auto-compress ho jayega)</p>' +
          '<input type="file" id="proof-file-' + i + '" accept="image/*" />' +
          '<span id="proof-preview-' + i + '"></span></div>';
      }
      return '<div class="proof-item">' + head +
        '<p class="hint">Type your proof here. Never send a password.</p>' +
        '<textarea id="proof-text-' + i + '" placeholder="Type your proof here"></textarea></div>';
    }).join("");
    const desc = String(task.description || "").trim();
    const steps = taskSteps(task).map((s) => String(s || "").trim()).filter(Boolean);
    const expected = [...(desc ? [desc] : []), ...steps];
    if (!expected.length) expected.push("Task complete karo aur neeche apna proof submit karo.");
    const requiredList = reqs.map((r) =>
      esc(r.label) + " — " + (r.type === "screenshot"
        ? "upload a clear screenshot"
        : "type your text proof") +
      (r.required ? "" : " (optional)"));
    return '<h2 class="sg-title">' + esc(task.title || "Task") + "</h2>" +
      '<p class="muted small">Reward: <strong>+' + money(task.reward) + "</strong></p>" +
      '<section class="sg-section">' + sgHead("What is expected from freelancers?") +
        '<ol class="sg-list">' + expected.map((s) => "<li>" + esc(s) + "</li>").join("") + "</ol></section>" +
      '<section class="sg-section">' + sgHead("Required proof that task was finished?") +
        '<ol class="sg-list">' + requiredList.map((s) => "<li>" + s + "</li>").join("") + "</ol></section>" +
      '<section class="sg-section">' + sgHead("Submit your proofs below") + fields + "</section>" +
      '<div class="row" style="margin-top:16px">' +
        '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
        '<button class="btn" data-action="submit-proof" data-id="' + esc(task.id) + '" style="flex:1;background:var(--green);color:#fff" ' +
        (S.busy ? "disabled" : "") + ">SUBMIT PROOFS</button></div>";
  }

  // Compress screenshot to a data URL that fits a Firestore document (<1MB).
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (!file.type.startsWith("image/")) return reject(new Error("Sirf image file upload karo."));
      if (file.size > 8 * 1024 * 1024) return reject(new Error("Image bohat bari hai (max 8MB)."));
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxDim = 1280;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        let dataUrl = canvas.toDataURL("image/jpeg", 0.82);
        if (dataUrl.length > 900000) dataUrl = canvas.toDataURL("image/jpeg", 0.55);
        if (dataUrl.length > 950000) return reject(new Error("Screenshot compress ke baad bhi bara hai — chhoti image try karo."));
        resolve(dataUrl);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Image parhi nahi ja saki.")); };
      img.src = url;
    });
  }

  async function submitProof(taskId) {
    const task = S.tasks.find((t) => t.id === taskId);
    if (!task || S.busy) return;
    const maxPos = Number(task.maxPos) || 1;
    if (positionsTaken(taskId) >= maxPos) {
      toast("Is task par tumhari positions puri ho chuki hain (" + maxPos + ").");
      return;
    }
    const reqs = proofRequirements(task);
    let screenshotUrl = "";
    const textParts = [];
    // Capture inputs BEFORE re-rendering for busy state, warna
    // render file/text selection saaf kar deta hai.
    const captured = reqs.map((r, i) => {
      if (r.type === "screenshot") {
        const input = document.getElementById("proof-file-" + i);
        return { file: (input && input.files && input.files[0]) || null };
      }
      return { value: ((document.getElementById("proof-text-" + i) || {}).value || "").trim() };
    });
    S.busy = true; render();
    try {
      for (let i = 0; i < reqs.length; i++) {
        const r = reqs[i];
        if (r.type === "screenshot") {
          const file = captured[i].file;
          if (!file && r.required) throw new Error(r.label + " ka screenshot zaroori hai.");
          if (file) screenshotUrl = await fileToDataUrl(file);
        } else {
          const value = captured[i].value;
          if (!value && r.required) throw new Error(r.label + " ka text proof zaroori hai.");
          if (value) textParts.push(value);
        }
      }
      await db.collection("task_submissions").add({
        taskId,
        taskTitle: task.title || "",
        reward: Number(task.reward) || 0,
        uid: S.user.uid,
        posterUid: task.postedBy || "",
        workerName: (S.profile && S.profile.name) || "",
        workerEmail: (S.profile && S.profile.email) || S.user.email || "",
        screenshotUrl,
        textProof: textParts.join("\n"),
        status: "pending",
        createdAt: TS(),
      });
      S.sheet = null;
      toast("Proof submit ho gaya — review ka wait karo.");
      await loadAll();
      S.tab = "tasks";
    } catch (err) {
      toast((err && err.message) || "Proof submit nahi ho saka.");
    } finally {
      S.busy = false;
      render();
    }
  }

  // ----------------------------------------------------------------- wallet
  function historyHtml() {
    const rows = [
      ...S.deposits.map((d) => ({ ...d, _type: "Deposit" })),
      ...S.withdraws.map((w) => ({ ...w, _type: "Withdraw" })),
    ].sort(byNewest);
    if (!rows.length) return '<div class="card empty">Abhi koi deposit/withdraw history nahi.</div>';
    return rows.map((r) => {
      const txHash = r.txHash || r.txid || "";
      const isPendingGateway = r._type === "Deposit" && r.gateway &&
        String(r.status || "").toLowerCase() === "pending";
      return '<article class="card"><div class="row spread"><strong>' + r._type + " · " + money(r.amount) +
        "</strong>" + statusPill(r.status) + "</div>" +
        '<div class="small muted">' + esc(methodLabel(r)) +
        (r.amountPkr ? " · Rs " + esc(r.amountPkr) : "") +
        (r.account ? " · " + esc(r.account) : "") +
        (r.reference ? " · Ref: " + esc(r.reference) : "") +
        " · " + esc(fmtDate(r.createdAt)) + "</div>" +
        (txHash
          ? '<div class="row wrap" style="margin-top:6px"><span class="small mono">Tx: ' +
            esc(shortHash(txHash)) + '</span>' +
            '<button class="btn ghost small-btn" data-action="copy-text" data-text="' +
            esc(txHash) + '" data-msg="Tx hash copy ho gaya.">Copy</button></div>'
          : "") +
        (isPendingGateway
          ? '<div style="margin-top:8px"><button class="btn secondary small-btn" data-action="gateway-check" data-id="' +
            esc(r.paymentId || r.id) + '" ' + (S.busy ? "disabled" : "") +
            ">Check &amp; credit</button></div>"
          : "") +
        (r.screenshotUrl ? '<img class="thumb" alt="Payment screenshot" src="' + esc(r.screenshotUrl) + '" />' : "") +
        "</article>";
    }).join("");
  }

  // SproutGigs-style earnings breakdown (display only — koi money logic nahi).
  // Tasks Earnings asal submissions se; Cashback ka abhi koi source nahi,
  // is liye woh card $0.00 dikhata hai (SproutGigs ke Gigs card ki tarah).
  const money2 = (n) => "$" + (Number(n) || 0).toFixed(2);
  function earningsCardHtml(title, last3, currentEarned, currentPending) {
    const row = (label, amount) =>
      '<div class="row spread earn-row"><span>' + esc(label) +
      '</span><span class="earn-amt">' + money2(amount) + "</span></div>";
    return '<section class="card"><h2>' + esc(title) + "</h2>" +
      '<div class="earn-grid">' +
        '<div><div class="earn-head">Last 3 Months</div>' +
          last3.map((m) => row(m.label, m.amount)).join("") +
        "</div>" +
        '<div><div class="earn-head">Current Month</div>' +
          row("Earned", currentEarned) + row("Pending", currentPending) +
        "</div>" +
      "</div></section>";
  }
  function earningsBreakdownHtml() {
    const now = new Date();
    const monthKey = (d) => d.getFullYear() * 12 + d.getMonth();
    const monthLabel = (d) => d.toLocaleDateString("en-GB", { month: "short" });
    const last3 = [3, 2, 1].map((back) => {
      const d = new Date(now.getFullYear(), now.getMonth() - back, 1);
      return { key: monthKey(d), label: monthLabel(d), amount: 0 };
    });
    const currentKey = monthKey(now);
    let currentEarned = 0;
    let currentPending = 0;
    (S.mySubmissions || []).forEach((s) => {
      const reward = Number(s.reward) || 0;
      if (!(reward > 0)) return;
      const status = String(s.status || "").toLowerCase();
      const t = tsValue(s.createdAt);
      if (status === "pending") { currentPending += reward; return; }
      if (status !== "approved" || !t) return; // bina date wali monthly bucket mein nahi
      const key = monthKey(new Date(t));
      if (key === currentKey) currentEarned += reward;
      else {
        const bucket = last3.find((m) => m.key === key);
        if (bucket) bucket.amount += reward;
      }
    });
    const zero3 = last3.map((m) => ({ label: m.label, amount: 0 }));
    return earningsCardHtml("Tasks Earnings", last3, currentEarned, currentPending) +
      earningsCardHtml("Cashback Earnings", zero3, 0, 0);
  }


  // Store page (sirf page/design — abhi koi product, khareedari ya cashback
  // credit nahi; products aane par yahi page aage barhega).
  function storeEntryCardHtml() {
    return '<button type="button" class="card store-entry" data-action="open-store">' +
      '<span class="store-entry-ico">\u{1F6CD}</span>' +
      '<span class="store-entry-text"><strong>Store</strong>' +
      '<span class="small muted">Shopping par cashback — jald aa raha hai</span></span>' +
      '<span class="badge">Coming soon</span><span class="store-entry-chev">›</span></button>';
  }
  function storeView() {
    const cats = [
      ["all", "All"], ["mobile", "Mobile"], ["fashion", "Fashion"],
      ["home", "Home"], ["electronics", "Electronics"],
    ];
    return (
      '<section class="card store-banner"><h2>\u{1F6CD} Store — Cashback</h2>' +
        '<p class="small" style="margin:0">Yahan shopping karne par tumhein <strong>cashback</strong> milega — ' +
        "khareedari ki raqam ka kuch hissa wapas tumhare balance mein. " +
        "Products abhi lagaye ja rahe hain, store jald khulega.</p></section>" +
      '<section class="card"><div class="earn-grid">' +
        '<div><div class="earn-head">Cashback earned</div>' +
          '<div class="store-amt">' + money2(0) + "</div></div>" +
        '<div><div class="earn-head">Pending</div>' +
          '<div class="store-amt">' + money2(0) + "</div></div>" +
      "</div></section>" +
      "<section>" + chipsHtml("store", cats, S.storeCategory) + "</section>" +
      '<section class="store-grid">' +
        '<div class="card empty store-empty"><div class="store-empty-ico">\u{1F6CD}</div>' +
        "<strong>Products coming soon</strong>" +
        '<p class="small muted" style="margin:6px 0 0">Abhi koi product nahi hai. ' +
        "Jab products aayen ge, woh yahan nazar aayen ge aur har khareedari par cashback milega.</p></div>" +
      "</section>"
    );
  }

  function walletView() {
    const p = S.profile || {};
    return (
      '<section class="card balance-card"><div class="muted small">Main balance</div>' +
        '<div class="balance-amount">' + money(p.mainBalance) + "</div>" +
        '<div class="small">Minimum withdrawal ' + money(S.settings.minWithdrawal) + "</div></section>" +
      '<section class="row">' +
        '<button class="btn" data-action="open-sheet" data-sheet="deposit" style="flex:1">Manual Deposit</button>' +
        '<button class="btn secondary" data-action="open-sheet" data-sheet="withdraw" style="flex:1">Withdraw</button>' +
      "</section>" +
      earningsBreakdownHtml() +
      storeEntryCardHtml() +
      autoDepositHtml() +
      usdtDepositHtml() +
      upgradeCardHtml() +
      '<section><h2 style="margin:0 0 10px">Deposit &amp; Withdraw History</h2>' +
        '<div class="list">' + historyHtml() + "</div></section>"
    );
  }

  // ------------------------------------------- Phase 3: auto deposit UI
  function easypaisaPreviewText(pkr) {
    const rate = Number(S.settings && S.settings.pkrRate) || 0;
    if (!(rate > 0)) return "";
    const usd = (Number(pkr) || 0) / rate;
    return "≈ " + money(Math.round(usd * 100) / 100) + " credit hoga (rate Rs " + rate + " / $1)";
  }

  function autoDepositHtml() {
    const cfg = S.serverConfig || {};
    const rate = Number(S.settings && S.settings.pkrRate) || 0;
    const choice = S.gatewayChoice;
    const gwBtn = (id, label, configured) =>
      '<button type="button" class="chip' + (choice === id ? " active" : "") +
      '" data-action="gateway-choice" data-gateway="' + id + '"' +
      (configured ? "" : " disabled") + ">" + label + "</button>";
    let body = "";
    if (choice === "easypaisa") {
      if (!cfg.easypaisaConfigured) {
        body = '<p class="muted small">Easypaisa auto deposit abhi available nahi — admin ne gateway set nahi kiya. Manual deposit use karo.</p>';
      } else if (!(rate > 0)) {
        body = '<div class="error">Admin ne abhi PKR rate set nahi kiya (Admin → Settings → PKR rate) — Easypaisa auto deposit rate set honay ke baad chalega. Manual deposit use karo.</div>';
      } else {
        body =
          '<label class="field">Amount (PKR)<input type="number" id="auto-amount" min="0" step="1" inputmode="numeric" placeholder="300" value="' +
            esc(S.autoDepDraft.amount) + '" /></label>' +
          '<div class="small muted" id="easypaisa-preview">' + esc(easypaisaPreviewText(S.autoDepDraft.amount)) + "</div>" +
          '<label class="field">Easypaisa phone number<input type="tel" id="auto-phone" inputmode="tel" autocomplete="tel" placeholder="03xx-xxxxxxx" value="' +
            esc(S.autoDepDraft.phone) + '" /></label>' +
          (cfg.easypaisaTestMode ? '<div class="notice">Test mode on hai — asal paisay nahi kategay.</div>' : "") +
          '<button class="btn block" data-action="gateway-pay" ' + (S.busy ? "disabled" : "") + ">Pay with Easypaisa</button>";
      }
    } else {
      if (!cfg.binancePayConfigured) {
        body = '<p class="muted small">Binance Pay auto deposit abhi available nahi — admin ne gateway set nahi kiya. Manual deposit use karo.</p>';
      } else {
        body =
          '<label class="field">Amount ($)<input type="number" id="auto-amount" min="0" step="0.01" inputmode="decimal" placeholder="1" value="' +
            esc(S.autoDepDraft.amount) + '" /></label>' +
          (cfg.binancePayTestMode ? '<div class="notice">Test mode on hai — asal paisay nahi kategay.</div>' : "") +
          '<button class="btn block" data-action="gateway-pay" ' + (S.busy ? "disabled" : "") + ">Pay with Binance Pay</button>";
      }
    }
    // Pending payment (is session ka) — instructions + Check & credit.
    let pendingHtml = "";
    const pend = S.gatewayPending;
    if (pend && pend.paymentId) {
      pendingHtml = '<div class="notice" style="margin-top:12px">' +
        "<strong>Payment pending hai — " + esc(methodLabel(pend)) + " · " + money(pend.amountUsd) +
        (pend.amountPkr ? " (Rs " + esc(pend.amountPkr) + ")" : "") + "</strong>" +
        (pend.instructions ? '<div style="margin-top:6px">' + esc(pend.instructions) + "</div>" : "") +
        (pend.checkoutUrl
          ? '<div style="margin-top:8px"><a class="btn secondary small-btn" href="' + esc(pend.checkoutUrl) +
            '" target="_blank" rel="noopener noreferrer">Payment page kholo</a></div>'
          : "") +
        (pend.qrContent
          ? '<div class="code-box mono" style="margin-top:8px">' + esc(pend.qrContent) + "</div>" +
            '<button class="btn ghost small-btn" data-action="copy-text" data-text="' + esc(pend.qrContent) +
            '" data-msg="QR content copy ho gaya.">Copy QR content</button>'
          : "") +
        '<div class="small" style="margin-top:8px">Payment karne ke baad neeche wala button dabao — server khud verify karke balance credit karega.</div>' +
        '<button class="btn block" style="margin-top:8px" data-action="gateway-check" data-id="' +
          esc(pend.paymentId) + '" ' + (S.busy ? "disabled" : "") + ">Check &amp; credit</button></div>";
    }
    // History se pending gateway deposits (page reload ke baad bhi check ho saken).
    const pendingRows = S.deposits.filter((d) => d.gateway &&
      String(d.status || "").toLowerCase() === "pending" &&
      (!pend || (d.paymentId || d.id) !== pend.paymentId));
    const pendingList = pendingRows.length
      ? '<div class="list" style="margin-top:12px">' + pendingRows.map((d) =>
          '<div class="row spread"><span class="small">' + esc(methodLabel(d)) + " · " + money(d.amount) +
          '<span class="muted"> · ' + esc(fmtDate(d.createdAt)) + "</span></span>" +
          '<button class="btn secondary small-btn" data-action="gateway-check" data-id="' +
          esc(d.paymentId || d.id) + '" ' + (S.busy ? "disabled" : "") + ">Check &amp; credit</button></div>"
        ).join("") + "</div>"
      : "";
    return '<section class="card"><h2>Auto deposit</h2>' +
      '<p class="muted small">Gateway se pay karo — payment confirm hotay hi balance khud credit ho jayega, admin approval nahi chahiye.</p>' +
      '<div class="chips">' +
        gwBtn("binance-pay", "Binance Pay", cfg.binancePayConfigured) +
        gwBtn("easypaisa", "Easypaisa", cfg.easypaisaConfigured) +
      "</div>" +
      (!cfg.binancePayConfigured && !cfg.easypaisaConfigured
        ? '<p class="muted small" style="margin-top:10px">Auto deposit abhi available nahi — admin ne gateway set nahi kiya. Upar wala Manual Deposit use karo.</p>'
        : "") +
      body +
      (S.gatewayMessage ? '<div class="notice" style="margin-top:12px">' + esc(S.gatewayMessage) + "</div>" : "") +
      pendingHtml + pendingList +
      "</section>";
  }

  async function gatewayPay() {
    if (S.busy) return;
    const gateway = S.gatewayChoice;
    const amount = Number(S.autoDepDraft.amount);
    const phone = String(S.autoDepDraft.phone || "").trim();
    if (!(amount > 0)) return toast(gateway === "easypaisa" ? "Amount PKR mein theek likho." : "Amount theek likho.");
    if (gateway === "easypaisa") {
      if (!((Number(S.settings.pkrRate) || 0) > 0))
        return toast("Admin ne abhi PKR rate set nahi kiya.");
      if (!phone) return toast("Easypaisa phone number likho.");
    }
    S.busy = true; S.gatewayMessage = ""; render();
    try {
      const body = { gateway, amount };
      if (gateway === "easypaisa") body.phone = phone;
      const r = await apiPost("/api/gateway/create-payment", body);
      S.gatewayPending = {
        paymentId: r.paymentId, gateway: r.gateway || gateway,
        amountUsd: r.amountUsd, amountPkr: r.amountPkr,
        checkoutUrl: r.checkoutUrl || "", qrContent: r.qrContent || "",
        instructions: r.instructions || "",
      };
      S.gatewayMessage = "Payment bana di hai — instructions ke mutabiq pay karo, phir 'Check & credit' dabao.";
      await loadAll();
    } catch (err) {
      if (err && (err.code === "gateway-not-configured" || err.status === 503)) {
        S.gatewayMessage = "Ye gateway abhi available nahi — admin ne gateway set nahi kiya. Manual deposit use karo.";
        await loadServerConfig();
      } else {
        S.gatewayMessage = (err && err.message) || "Payment nahi ban saki.";
      }
    } finally { S.busy = false; render(); }
  }

  async function gatewayCheck(paymentId) {
    if (S.busy || !paymentId) return;
    S.busy = true; render();
    try {
      const r = await apiPost("/api/gateway/verify-payment", { paymentId });
      if (r && r.paid) {
        if (S.gatewayPending && S.gatewayPending.paymentId === paymentId) S.gatewayPending = null;
        S.gatewayMessage = "";
        toast("Payment confirm ho gayi — " + money(r.amount) + " balance mein credit ho gaya.");
        await loadAll();
      } else {
        S.gatewayMessage = "Payment abhi confirm nahi hui — pehle gateway par payment mukammal karo, phir dobara 'Check & credit' dabao.";
        toast("Payment abhi confirm nahi hui.");
      }
    } catch (err) {
      S.gatewayMessage = (err && err.message) || "Payment check nahi ho saki.";
    } finally { S.busy = false; render(); }
  }

  // ---------------------------------------------- Phase 3: USDT deposit
  function usdtDepositHtml() {
    const address = (S.settings && S.settings.usdtReceivingAddress || "").trim();
    const network = usdtNetworkLabel();
    if (!address) {
      return '<section class="card"><h2>USDT (wallet) deposit</h2>' +
        '<p class="muted small">Admin ne abhi USDT address set nahi kiya — ye deposit abhi available nahi. Manual deposit use karo.</p></section>';
    }
    return '<section class="card"><h2>USDT (wallet) deposit</h2>' +
      '<p class="muted small">Neeche walay address par <strong>' + network + '</strong> network se USDT bhejo, phir transaction ID (txid) aur amount likh kar verify karo — server on-chain check karke khud credit karega.</p>' +
      '<div class="small muted">Network: <strong>' + network + "</strong></div>" +
      '<div class="code-box mono">' + esc(address) + "</div>" +
      '<button class="btn secondary small-btn" data-action="copy-text" data-text="' + esc(address) +
        '" data-msg="USDT address copy ho gaya.">Copy address</button>' +
      '<div class="warn" style="margin-top:12px">Sirf sahi network (' + network +
        ') par bhejo — ghalat network par bheje gaye paisay wapas nahi milenge.</div>' +
      '<label class="field">Transaction ID (txid)<input type="text" id="usdt-txid" autocomplete="off" placeholder="0x…" value="' +
        esc(S.usdtDepDraft.txid) + '" /></label>' +
      '<label class="field">Amount ($)<input type="number" id="usdt-amount" min="0" step="0.01" inputmode="decimal" placeholder="1" value="' +
        esc(S.usdtDepDraft.amount) + '" /></label>' +
      '<button class="btn block" data-action="usdt-verify-deposit" ' + (S.busy ? "disabled" : "") +
        ">Verify &amp; credit</button></section>";
  }

  async function usdtVerifyDeposit() {
    if (S.busy) return;
    const txid = String(S.usdtDepDraft.txid || "").trim();
    const amount = Number(S.usdtDepDraft.amount);
    if (!txid) return toast("Transaction ID (txid) likho.");
    if (!(amount > 0)) return toast("Amount theek likho.");
    S.busy = true; render();
    try {
      const r = await apiPost("/api/usdt/verify-deposit", { txid, amount });
      S.usdtDepDraft = { txid: "", amount: "" };
      toast("USDT deposit confirm ho gaya — " + money(r.amount != null ? r.amount : amount) + " credit ho gaya.");
      await loadAll();
    } catch (err) {
      // Refusals (wrong amount/address, unconfirmed, reused txid) server
      // clear message mein deta hai — waisa hi dikhao.
      toast((err && err.message) || "USDT deposit verify nahi ho saka.");
    } finally { S.busy = false; render(); }
  }

  function depositSheetHtml() {
    const s = S.settings || {};
    const instructions = s.depositInstructions || s.manualDepositInstructions || "";
    return "<h2>Manual deposit</h2>" +
      '<p class="muted small">Pehle payment bhejo, phir yahan request submit karo. Admin approve karega to balance credit hoga.</p>' +
      (instructions ? '<div class="notice">' + esc(instructions) + "</div>" : "") +
      '<label class="field">Method<select id="dep-method">' +
        '<option value="Easypaisa">Easypaisa</option>' +
        '<option value="Binance USDT">Binance USDT</option></select></label>' +
      '<label class="field">Amount ($)<input type="number" id="dep-amount" min="0" step="0.01" inputmode="decimal" placeholder="1" /></label>' +
      '<label class="field">Reference / transaction ID<span class="hint">Payment ka reference likho</span>' +
        '<input type="text" id="dep-reference" placeholder="Reference" /></label>' +
      '<label class="field">Payment screenshot (optional)<input type="file" id="dep-file" accept="image/*" /></label>' +
      '<div class="row" style="margin-top:16px">' +
        '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
        '<button class="btn" data-action="submit-deposit" style="flex:1" ' + (S.busy ? "disabled" : "") + ">SUBMIT</button></div>";
  }

  async function submitDeposit() {
    if (S.busy) return;
    const method = document.getElementById("dep-method").value;
    const amount = Number(document.getElementById("dep-amount").value);
    const reference = document.getElementById("dep-reference").value.trim();
    const file = (document.getElementById("dep-file").files || [])[0];
    if (!(amount > 0)) return toast("Amount theek likho.");
    if (!reference && !file) return toast("Reference ya screenshot zaroori hai.");
    S.busy = true; render();
    try {
      const screenshotUrl = file ? await fileToDataUrl(file) : "";
      await db.collection("deposits").add({
        uid: S.user.uid, amount, method, reference, screenshotUrl,
        status: "pending", createdAt: TS(),
      });
      S.sheet = null;
      toast("Deposit request submit ho gayi — admin approval ka wait karo.");
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Deposit request nahi gayi.");
    } finally { S.busy = false; render(); }
  }

  const usdtAutoWithdrawOn = () =>
    !!(S.serverConfig && S.serverConfig.usdtAutoWithdrawConfigured);
  const usdtAutoWithdrawMin = () => {
    const v = Number(S.settings && S.settings.usdtAutoWithdrawMin);
    return Number.isFinite(v) && v >= 0 ? v : 1;
  };

  function withdrawSheetHtml() {
    const d = S.wdDraft;
    const isAuto = d.method === "Binance USDT" && usdtAutoWithdrawOn();
    const min = isAuto ? usdtAutoWithdrawMin() : S.settings.minWithdrawal;
    return "<h2>Withdraw</h2>" +
      (isAuto
        ? '<div class="notice">USDT auto withdraw on hai — amount foran tumharay wallet address par bhej diya jayega, admin approval nahi chahiye. Minimum ' +
          money(min) + ".</div>"
        : '<p class="muted small">Minimum ' + money(min) +
          ". Admin approval ke baad payment 7 business days ke andar hoti hai.</p>") +
      '<label class="field">Method<select id="wd-method">' +
        '<option value="Easypaisa"' + (d.method === "Easypaisa" ? " selected" : "") + ">Easypaisa</option>" +
        '<option value="Binance USDT"' + (d.method === "Binance USDT" ? " selected" : "") + ">Binance USDT</option></select></label>" +
      '<label class="field">' + (isAuto ? "USDT wallet address" : "Account") +
        '<span class="hint">' + (isAuto
          ? usdtNetworkLabel() + " network ka apna USDT address likho — ghalat address par paisay wapas nahi milenge"
          : "Easypaisa number ya Binance USDT UID/address — sirf yahan likho, chat mein nahi") + "</span>" +
        '<input type="text" id="wd-account" placeholder="' + (isAuto ? "Wallet address" : "Account") +
        '" autocomplete="off" value="' + esc(d.account) + '" /></label>' +
      '<label class="field">Amount ($)<input type="number" id="wd-amount" min="0" step="0.01" inputmode="decimal" placeholder="1" value="' +
        esc(d.amount) + '" /></label>' +
      '<div class="row" style="margin-top:16px">' +
        '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
        '<button class="btn" data-action="submit-withdraw" style="flex:1" ' + (S.busy ? "disabled" : "") + ">" +
        (isAuto ? "SEND NOW" : "SUBMIT") + "</button></div>";
  }

  function withdrawSuccessSheetHtml() {
    const txHash = S.sheet.txHash || "";
    return "<h2>Withdrawal sent ✓</h2>" +
      '<p class="muted">' + money(S.sheet.amount) + " USDT tumharay wallet address par bhej diya gaya hai.</p>" +
      (txHash
        ? '<div class="small muted">Transaction hash</div><div class="code-box mono">' + esc(txHash) + "</div>" +
          '<button class="btn secondary small-btn" data-action="copy-text" data-text="' + esc(txHash) +
          '" data-msg="Tx hash copy ho gaya.">Copy tx hash</button>'
        : "") +
      '<button class="btn block" data-action="close-sheet" style="margin-top:16px">Done</button>';
  }

  async function submitWithdraw() {
    if (S.busy) return;
    const p = S.profile || {};
    // Upgrade gate: non-upgraded non-admin cannot withdraw (auto par bhi pehle yehi).
    if (!p.upgradeStatus && !p.isAdmin) {
      S.sheet = { type: "upgrade-first" };
      render();
      return;
    }
    const method = S.wdDraft.method;
    const account = String(S.wdDraft.account || "").trim();
    const amount = Number(S.wdDraft.amount);
    const isAuto = method === "Binance USDT" && usdtAutoWithdrawOn();
    if (!account) return toast(isAuto ? "USDT wallet address likho." : "Account likho.");
    const min = isAuto ? usdtAutoWithdrawMin() : S.settings.minWithdrawal;
    if (!(amount >= min))
      return toast("Minimum withdrawal " + money(min) + " hai.");
    if (amount > (Number(p.mainBalance) || 0)) return toast("Balance kam hai.");
    S.busy = true; render();
    try {
      if (isAuto) {
        // Server hot wallet se foran bhejta hai; clientRequestId double-send rokta hai.
        const clientRequestId = (window.crypto && typeof crypto.randomUUID === "function")
          ? crypto.randomUUID()
          : "wd-" + Date.now() + "-" + Math.random().toString(36).slice(2, 12);
        const r = await apiPost("/api/usdt/auto-withdraw", { amount, address: account, clientRequestId });
        S.wdDraft = { method: "Binance USDT", account: "", amount: "" };
        S.sheet = { type: "withdraw-success", txHash: r.txHash || "", amount: r.amount != null ? r.amount : amount };
        toast("Withdrawal bhej diya gaya ✓");
        await loadAll();
      } else {
        // No debit at request time: balance is debited on admin approval
        // (Phase 2 review queue), matching the current app.
        await db.collection("withdraws").add({
          uid: S.user.uid, amount, method, account,
          status: "pending", createdAt: TS(),
        });
        S.wdDraft = { method, account: "", amount: "" };
        S.sheet = null;
        toast("Withdrawal request submit ho gayi — approval ke baad 7 business days mein payment hogi.");
        await loadAll();
      }
    } catch (err) {
      if (err && (err.code === "upgrade-first" || err.status === 403)) {
        S.sheet = { type: "upgrade-first" };
      } else {
        // Insufficient hot wallet/gas/balance/minimum — server ka clear message.
        toast((err && err.message) || "Withdrawal nahi ho saki.");
      }
    } finally { S.busy = false; render(); }
  }

  function upgradeFirstSheetHtml() {
    return "<h2>Upgrade first</h2>" +
      '<p class="muted">Withdrawal ke liye pehle account upgrade karo — fee ' +
      money(S.settings.upgradeFee) + " main balance se kategi.</p>" +
      '<div class="row" style="margin-top:16px">' +
        '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
        '<button class="btn" data-action="upgrade" style="flex:1">Upgrade — ' + money(S.settings.upgradeFee) + "</button></div>";
  }

  // ------------------------------------------------------------------- team
  // A plain member cannot read other users docs (Firestore Rules), so a
  // referred member counts as upgraded when their sign-up bonus record is
  // credited (same fallback as the Muse app). Staff reads are Phase 2.
  const referralUpgraded = (r) =>
    r.referredUpgradeStatus === true || String(r.status).toLowerCase() === "credited";

  function teamListHtml() {
    const q = S.teamSearch.trim().toLowerCase();
    const shown = signupReferrals().filter((r) => {
      if (S.teamFilter === "upgraded" && !referralUpgraded(r)) return false;
      if (S.teamFilter === "not-upgraded" && referralUpgraded(r)) return false;
      if (q) {
        const hay = ((r.referredName || "") + " " + (r.referredEmail || "")).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (!shown.length) return '<div class="card empty">Koi team member match nahi hua.</div>';
    return shown.map((r) =>
      '<article class="card"><div class="row spread"><strong>' + esc(r.referredName || "Member") + "</strong>" +
      (referralUpgraded(r) ? '<span class="badge upgraded">★ Upgraded</span>' : statusPill(r.status)) + "</div>" +
      '<div class="small" style="word-break:break-all">' + esc(r.referredEmail || "") + "</div>" +
      '<div class="small muted">Bonus ' + money(r.reward) + " · " + esc(fmtDate(r.createdAt)) + "</div></article>"
    ).join("");
  }

  function teamView() {
    const p = S.profile || {};
    const link = location.origin + "/?ref=" + encodeURIComponent(p.referralCode || "");
    const list = signupReferrals();
    const counts = {
      all: list.length,
      upgraded: list.filter(referralUpgraded).length,
      "not-upgraded": list.filter((r) => !referralUpgraded(r)).length,
    };
    return (
      '<section class="card"><h2>My referral</h2>' +
        '<p class="muted small">Referral code</p>' +
        '<div class="row spread"><strong style="font-size:22px;letter-spacing:1px">' + esc(p.referralCode || "—") + "</strong>" +
        '<button class="btn secondary" data-action="copy-code">Copy code</button></div>' +
        '<label class="field">Referral link<input type="text" id="ref-link" readonly value="' + esc(link) + '" /></label>' +
        '<div class="row"><button class="btn" data-action="share-link" style="flex:1">Share</button>' +
        '<button class="btn ghost" data-action="copy-link" style="flex:1">Copy link</button></div>' +
        '<p class="muted small">Referred member upgrade kare to tumhein ' + money(S.settings.referralBonus) +
        " bonus milega, aur un ki task earning par 10% commission.</p></section>" +
      '<section><h2 style="margin:0 0 10px">My referrals</h2>' +
        chipsHtml("team", [
          ["all", "All", counts.all],
          ["upgraded", "Upgraded", counts.upgraded],
          ["not-upgraded", "Not upgraded", counts["not-upgraded"]],
        ], S.teamFilter) +
        '<label class="field"><input type="search" id="team-search" placeholder="Naam ya email search karo" value="' +
        esc(S.teamSearch) + '" /></label>' +
        '<div class="list" id="team-list">' + teamListHtml() + "</div></section>"
    );
  }

  function adminView() {
    if (!isStaffUser()) {
      return '<section class="card"><h2>Admin</h2><p class="muted">Ye section sirf admin/employee ke liye hai.</p></section>';
    }
    if (!isAdminUser()) {
      // Employee: review queues only.
      return '<section class="row spread"><h2 style="margin:0">Review queues</h2>' +
        '<span class="badge">Employee</span></section>' + reviewQueuesHtml();
    }
    const sections = [
      ["review", "Review queues"], ["post", "Post a Task"], ["jobs", "My Jobs"],
      ["templates", "Templates"], ["proofs", "All submissions/Proofs"],
      ["users", "Users"], ["settings", "Settings"], ["announcement", "Announcement"],
    ];
    const chips = '<div class="chips section-chips">' + sections.map(([id, label]) =>
      '<button type="button" class="chip' + (S.adminSection === id ? " active" : "") +
      '" data-action="admin-section" data-section="' + id + '">' + label + "</button>").join("") + "</div>";
    let body = "";
    if (S.adminSection === "post") {
      if (!S.draft) S.draft = blankDraft("post-admin", "admin");
      body = postFormHtml();
    }
    else if (S.adminSection === "jobs") body = jobsHtml("admin");
    else if (S.adminSection === "templates") body = templatesHtml();
    else if (S.adminSection === "proofs") body = allSubmissionsHtml();
    else if (S.adminSection === "users") body = usersHtml();
    else if (S.adminSection === "settings") body = settingsHtml();
    else if (S.adminSection === "announcement") body = announcementHtml();
    else body = reviewQueuesHtml();
    return "<section>" + chips + "</section>" + body;
  }

  // ============================================================ Phase 2
  // Poster + Admin + Employee + Templates.
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const isAdminUser = () => !!(S.profile && S.profile.isAdmin);
  const isEmployeeUser = () => !!(S.profile && S.profile.isEmployee);
  const isStaffUser = () => isAdminUser() || isEmployeeUser();
  const categoryBadge = (t) => '<span class="badge">' + categoryLabel(taskCategory(t)) + "</span>";

  async function apiPost(path, body) {
    const token = await S.user.getIdToken();
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || data.message || ("Request failed (" + res.status + ")"));
      err.status = res.status;
      err.code = data.code || data.reason || "";
      err.data = data;
      throw err;
    }
    return data;
  }
  function apiErrorToast(err, fallback) {
    if (err && err.status === 503) {
      toast("Server settlement not configured yet — server par service account set honay ke baad ye chalega.");
    } else if (err && err.status === 409) {
      toast("Ye pehle hi review ho chuka hai.");
    } else {
      toast((err && err.message) || fallback || "Request nahi ho saki.");
    }
  }

  async function notifyUser(uid, title, message) {
    if (!uid) return;
    await safeGet(db.collection("notifications").add({
      uid, title, message, read: false, createdAt: TS(),
    }), null);
  }

  // ============================================================ Phase 3
  // Payments (gateway/USDT), FCM, AdSense, auto-logout. All money moves are
  // verified/settled by the server; the client never holds any secret.

  async function loadServerConfig() {
    try {
      const res = await fetch("/api/config");
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data || data.ok === false) throw new Error("config " + res.status);
      S.serverConfig = {
        binancePayConfigured: !!data.binancePayConfigured,
        easypaisaConfigured: !!data.easypaisaConfigured,
        binancePayTestMode: !!data.binancePayTestMode,
        easypaisaTestMode: !!data.easypaisaTestMode,
        usdtAutoWithdrawConfigured: !!data.usdtAutoWithdrawConfigured,
        serviceAccountConfigured: !!data.serviceAccountConfigured,
      };
      // Agar chosen gateway configured nahi aur doosra hai, to wohi select karo.
      if (S.gatewayChoice === "binance-pay" && !S.serverConfig.binancePayConfigured &&
          S.serverConfig.easypaisaConfigured) S.gatewayChoice = "easypaisa";
      if (S.gatewayChoice === "easypaisa" && !S.serverConfig.easypaisaConfigured &&
          S.serverConfig.binancePayConfigured) S.gatewayChoice = "binance-pay";
    } catch (err) {
      // Server config na mile to sab gateways "not configured" samjho —
      // manual deposit phir bhi chalta hai.
      console.warn("api/config:", err && err.message);
      S.serverConfig = {
        binancePayConfigured: false, easypaisaConfigured: false,
        binancePayTestMode: false, easypaisaTestMode: false,
        usdtAutoWithdrawConfigured: false, serviceAccountConfigured: false,
      };
    }
    return S.serverConfig;
  }

  const usdtNetworkLabel = () =>
    (S.settings && S.settings.usdtNetwork === "trc20") ? "TRC20" : "BEP20";
  const shortHash = (h) => {
    const v = String(h || "");
    return v.length > 18 ? v.slice(0, 10) + "…" + v.slice(-8) : v;
  };
  function methodLabel(r) {
    const raw = String((r && (r.gateway || r.method)) || "").trim();
    const k = raw.toLowerCase();
    if (k === "binance-pay" || k === "binance pay") return "Binance Pay";
    if (k === "easypaisa") return "Easypaisa";
    if (k === "usdt" || k === "usdt-wallet" || k === "usdt (wallet)") return "USDT (wallet)";
    return raw;
  }
  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(String(text || ""));
      toast(okMsg || "Copy ho gaya.");
    } catch (err) {
      toast("Copy nahi ho saka — manually copy karo.");
    }
  }

  // ---------------------------------------------------------- auto-logout
  let autoLogoutTimer = null;
  let lastActivityAt = 0;
  function clearAutoLogout() {
    if (autoLogoutTimer) { clearTimeout(autoLogoutTimer); autoLogoutTimer = null; }
  }
  function armAutoLogout() {
    clearAutoLogout();
    const mins = Number(S.settings && S.settings.autoLogoutMinutes) || 0;
    if (!S.user || !(mins > 0)) return; // 0 = off
    autoLogoutTimer = setTimeout(async () => {
      autoLogoutTimer = null;
      if (!S.user) return;
      S.sheet = null; S.page = null; S.draft = null; S.menuOpen = false;
      try { await auth.signOut(); } catch (err) { console.warn(err); }
      toast("Auto logout — dobara login karo");
    }, mins * 60 * 1000);
  }
  function noteActivity() {
    if (!S.user || !autoLogoutTimer) return;
    const now = Date.now();
    if (now - lastActivityAt < 1000) return; // throttled reset
    lastActivityAt = now;
    armAutoLogout();
  }
  ["click", "keydown", "touchstart", "scroll"].forEach((evName) =>
    document.addEventListener(evName, noteActivity, { passive: true }));

  // ------------------------------------------------------------------ FCM
  // Best-effort only: unsupported browser / denied permission / missing
  // VAPID key kabhi app ko break nahi karta. Permission session mein ek
  // hi baar mangi jati hai; deny ho jaye to dobara nag nahi.
  let fcmPermissionAsked = false;
  let fcmRegisteredUid = null;
  let fcmInitInProgress = false;
  let fcmForegroundBound = false;
  async function initFcm() {
    try {
      if (!S.user || fcmInitInProgress) return;
      if (fcmRegisteredUid === S.user.uid) return;
      const vapidKey = (S.settings && S.settings.fcmVapidKey || "").trim();
      if (!vapidKey) return;
      if (!("Notification" in window) || !("serviceWorker" in navigator)) return;
      if (!firebase.messaging) return;
      if (typeof firebase.messaging.isSupported === "function") {
        const supported = await firebase.messaging.isSupported();
        if (!supported) return;
      }
      if (Notification.permission === "denied") return;
      fcmInitInProgress = true;
      if (Notification.permission === "default") {
        if (fcmPermissionAsked) return;
        fcmPermissionAsked = true;
        const perm = await Notification.requestPermission();
        if (perm !== "granted") return;
      }
      const registration = await navigator.serviceWorker.register("/firebase-messaging-sw.js");
      const messaging = firebase.messaging();
      if (!fcmForegroundBound) {
        fcmForegroundBound = true;
        messaging.onMessage((payload) => {
          const n = (payload && (payload.notification || payload.data)) || {};
          const title = n.title || "Go Earn Vehari";
          const body = n.body || n.message || "";
          toast(body ? title + " — " + body : title);
          if (S.user) loadAll().then(() => render()).catch((err) => console.warn(err));
        });
      }
      const token = await messaging.getToken({ vapidKey, serviceWorkerRegistration: registration });
      if (token && S.user) {
        if (!S.profile || S.profile.fcmToken !== token) {
          try {
            await db.collection("users").doc(S.user.uid).update({ fcmToken: token, updatedAt: TS() });
          } catch (err) {
            // Kuch Rules updatedAt allow nahi karte — token phir bhi save karo.
            await db.collection("users").doc(S.user.uid).update({ fcmToken: token });
          }
          if (S.profile) S.profile.fcmToken = token;
        }
        fcmRegisteredUid = S.user.uid;
      }
    } catch (err) {
      console.warn("FCM init:", err && err.message);
    } finally {
      fcmInitInProgress = false;
    }
  }

  // -------------------------------------------------------------- AdSense
  // Sirf tab render hota hai jab admin ne publisher ID set ki ho; warna
  // koi placeholder box nahi. Script ek hi baar load hoti hai.
  function adsenseHtml() {
    const publisherId = (S.settings && S.settings.adsensePublisherId || "").trim();
    if (!publisherId) return "";
    const slotId = (S.settings && S.settings.adsenseSlotId || "").trim();
    return '<section class="adsense-slot"><ins class="adsbygoogle" style="display:block"' +
      ' data-ad-client="' + esc(publisherId) + '"' +
      (slotId ? ' data-ad-slot="' + esc(slotId) + '"' : "") +
      ' data-ad-format="auto" data-full-width-responsive="true"></ins></section>';
  }
  function scheduleAdsense() {
    const publisherId = (S.settings && S.settings.adsensePublisherId || "").trim();
    if (!publisherId || !S.user) return;
    try {
      let script = document.getElementById("adsbygoogle-script");
      if (!script) {
        script = document.createElement("script");
        script.id = "adsbygoogle-script";
        script.async = true;
        script.crossOrigin = "anonymous";
        script.src = "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=" +
          encodeURIComponent(publisherId);
        document.head.appendChild(script);
      }
      setTimeout(() => {
        document.querySelectorAll("ins.adsbygoogle:not([data-gev-pushed])").forEach((ins) => {
          ins.setAttribute("data-gev-pushed", "1");
          try { (window.adsbygoogle = window.adsbygoogle || []).push({}); }
          catch (err) { console.warn("AdSense:", err && err.message); }
        });
      }, 0);
    } catch (err) {
      console.warn("AdSense:", err && err.message);
    }
  }

  // ------------------------------------------------------- Phase 2 data
  async function loadPosterSubmissions() {
    const uid = S.user.uid;
    const ownIds = S.tasks.filter((t) => t.postedBy === uid).map((t) => t.id);
    const queries = [db.collection("task_submissions").where("posterUid", "==", uid).get()];
    for (let i = 0; i < ownIds.length; i += 10) {
      queries.push(db.collection("task_submissions").where("taskId", "in", ownIds.slice(i, i + 10)).get());
    }
    const snaps = await Promise.all(queries.map((q) => safeGet(q, null)));
    const byId = {};
    snaps.forEach((snap) => docsOf(snap).forEach((d) => { byId[d.id] = d; }));
    S.posterSubmissions = Object.values(byId).sort(byNewest);
  }

  async function loadStaffData() {
    const [subs, deps, wds, users] = await Promise.all([
      safeGet(db.collection("task_submissions").get(), null),
      safeGet(db.collection("deposits").get(), null),
      safeGet(db.collection("withdraws").get(), null),
      safeGet(db.collection("users").get(), null),
    ]);
    S.staff = {
      submissions: docsOf(subs).sort(byNewest),
      deposits: docsOf(deps).sort(byNewest),
      withdraws: docsOf(wds).sort(byNewest),
      users: docsOf(users),
    };
    S.staffLoaded = true;
    if ((!subs || !deps || !wds) && !S.staffToastShown) {
      S.staffToastShown = true;
      toast("Staff data pura load nahi ho saka — Firestore permissions check karo.");
    }
  }

  const staffUser = (uid) => S.staff.users.find((u) => u.id === uid) || null;
  function personLabel(uid, doc) {
    const u = uid ? staffUser(uid) : null;
    const name = (u && u.name) || (doc && (doc.workerName || doc.name || doc.userName)) || "";
    const email = (u && u.email) || (doc && (doc.workerEmail || doc.email || doc.userEmail)) || "";
    if (name && email) return name + " · " + email;
    if (name || email) return name || email;
    if (uid && S.user && uid === S.user.uid && S.profile) {
      return [S.profile.name, S.profile.email].filter(Boolean).join(" · ") || uid;
    }
    return uid ? "User " + String(uid).slice(0, 8) + "…" : "User";
  }
  const taskById = (id) => S.tasks.find((t) => t.id === id) || null;
  const submissionTaskTitle = (s) => s.taskTitle || ((taskById(s.taskId) || {}).title) || "Task";
  const normStatus = (s) => String((s && s.status) || "pending").toLowerCase();
  function statusCounts(list) {
    const c = { all: list.length, pending: 0, approved: 0, rejected: 0 };
    list.forEach((x) => { const k = normStatus(x); if (k in c) c[k]++; });
    return c;
  }
  const filterByStatus = (list, f) => list.filter((x) => f === "all" || normStatus(x) === f);
  function reviewChipsHtml(kind, list, active) {
    const c = statusCounts(list);
    return chipsHtml(kind, [
      ["all", "All", c.all], ["pending", "Pending", c.pending],
      ["approved", "Approved", c.approved], ["rejected", "Rejected", c.rejected],
    ], active);
  }
  const proofMediaHtml = (s) =>
    (s.screenshotUrl ? '<img class="thumb review-thumb" alt="Proof screenshot" src="' + esc(s.screenshotUrl) + '" />' : "") +
    (s.textProof ? '<p class="small proof-text">' + esc(s.textProof) + "</p>" : "") +
    (s.comment ? '<p class="small proof-text muted">Comment: ' + esc(s.comment) + "</p>" : "");

  // ------------------------------------------------------------ sub-pages
  function pageHeadHtml(title) {
    return '<div class="row subpage-head"><button class="btn ghost small-btn" data-action="page-back">← Back</button>' +
      "<h2>" + esc(title) + "</h2></div>";
  }
  function pageView() {
    const name = S.page && S.page.name;
    if (name === "post-form") return pageHeadHtml(formTitle()) + postFormHtml();
    if (name === "my-jobs") return pageHeadHtml(S.jobsKind === "admin" ? "My Jobs (Admin)" : "My Jobs") + jobsHtml(S.jobsKind);
    if (name === "templates") return pageHeadHtml("My Job Templates") + templatesHtml();
    if (name === "poster-review") return pageHeadHtml("Submissions for your tasks") + posterReviewHtml();
    if (name === "store") return pageHeadHtml("Store") + storeView();
    return homeView();
  }
  function resetJobFilters() {
    S.jobStatusFilter = "all"; S.jobCategoryFilter = "all"; S.jobSearch = ""; S.jobSort = "newest";
  }
  function openMyJobs(kind) {
    S.jobsKind = kind; resetJobFilters(); S.page = { name: "my-jobs" }; render();
  }
  function openTemplates(context) {
    S.templatesContext = context || "poster";
    S.templateSearch = ""; S.templateSort = "updated";
    S.page = { name: "templates" }; render();
  }

  // --------------------------------------------------------- post form
  function blankDraft(mode, kind) {
    return {
      mode, kind, templateId: "",
      title: "", description: "", category: "other",
      taskSteps: [""], proofs: [{ label: "Proof 1", type: "screenshot" }],
      workerCount: kind === "admin" ? 1 : 25,
      reward: kind === "admin" ? "" : 0.10, maxPos: 1, autoApproveDays: 7, saveTemplate: false,
    };
  }
  function draftFromSource(mode, kind, src) {
    const d = blankDraft(mode, kind);
    if (!src) return d;
    d.title = src.title || "";
    d.description = src.description || "";
    d.category = taskCategory(src);
    const steps = taskSteps(src).map((s) => String(s));
    d.taskSteps = steps.length ? steps.slice(0, 10) : [""];
    const proofs = proofRequirements(src);
    d.proofs = proofs.length
      ? proofs.map((p) => ({ label: p.label, type: p.type }))
      : [{ label: "Proof 1", type: "screenshot" }];
    d.workerCount = workerCount(src) || d.workerCount;
    d.reward = kind === "admin" ? (Number(src.reward) || 0) : 0.10;
    d.maxPos = kind === "admin" ? 1 : (Number(src.maxPos) || 1);
    d.autoApproveDays = Number(src.autoApproveDays) || 7;
    return d;
  }
  function openPostForm(mode, kind, src, templateId) {
    S.draft = draftFromSource(mode, kind, src);
    if (templateId) S.draft.templateId = templateId;
    S.page = { name: "post-form" };
    render();
  }
  function formTitle() {
    const d = S.draft || {};
    if (d.mode === "template-create-poster" || d.mode === "template-create-admin") return "New Template";
    if (d.mode === "template-edit") return "Edit Template";
    if (d.mode === "repost-poster" || d.mode === "repost-admin") return "Repost Task";
    return d.kind === "admin" ? "Post a Task (Admin)" : "Post a Task";
  }
  const isTemplateMode = () => S.draft && S.draft.mode.indexOf("template-") === 0;
  const posterHold = (workers) => round2(workers * 0.10 + 1 + workers * 0.01);

  function postFormHtml() {
    const d = S.draft;
    if (!d) return '<div class="card empty">Form load nahi hua.</div>';
    const admin = d.kind === "admin";
    const steps = d.taskSteps.map((s, i) =>
      '<div class="step-row"><span class="step-num">Step ' + (i + 1) + "</span>" +
      '<input type="text" data-draft-step="' + i + '" value="' + esc(s) + '" placeholder="Step ' + (i + 1) + '" />' +
      (i > 0 ? '<button type="button" class="btn ghost small-btn" data-action="remove-step" data-index="' + i + '">✕</button>' : "") +
      "</div>").join("");
    const proofs = d.proofs.map((p, i) =>
      '<div class="proof-row"><span class="step-num">Proof ' + (i + 1) + "</span>" +
      '<input type="text" data-draft-proof-label="' + i + '" value="' + esc(p.label) + '" placeholder="Proof ' + (i + 1) + ' label" />' +
      '<select data-draft-proof-type="' + i + '">' +
        '<option value="screenshot"' + (p.type === "screenshot" ? " selected" : "") + ">Screenshot</option>" +
        '<option value="text"' + (p.type === "text" ? " selected" : "") + ">Text</option></select>" +
      (i > 0 ? '<button type="button" class="btn ghost small-btn" data-action="remove-proof" data-index="' + i + '">✕</button>' : "") +
      "</div>").join("");
    const workers = Number(d.workerCount) || 0;
    const holdBox = admin
      ? '<div class="notice">Admin task — no hold, no platform fee. Reward approval par credit hoga.</div>'
      : '<div class="hold-box"><div class="row spread"><span>Total hold</span><strong id="hold-total">' +
        money(posterHold(workers)) + "</strong></div>" +
        '<div class="small muted" id="hold-breakdown">' + workers + " workers × $0.10 + $1 platform fee + " +
        workers + " × $0.01 commission</div>" +
        '<div class="small muted">Current balance: ' + money((S.profile || {}).mainBalance) + "</div></div>";
    const submitLabel = isTemplateMode()
      ? (d.mode === "template-edit" ? "Save Template" : "Create Template")
      : (d.mode.indexOf("repost") === 0 ? "Repost Task" : "Post Task");
    if (!admin) {
      // SproutGigs-style poster Post Task page (restyle only — same
      // fields, data-draft attributes, actions and posting logic).
      const sgSteps = d.taskSteps.map((s, i) =>
        '<div class="step-row"><span class="sg-num">' + (i + 1) + '.</span>' +
        '<input type="text" data-draft-step="' + i + '" value="' + esc(s) + '" placeholder="Step ' + (i + 1) + '" />' +
        (i > 0 ? '<button type="button" class="btn ghost small-btn" data-action="remove-step" data-index="' + i + '">✕</button>' : "") +
        "</div>").join("");
      const sgProofs = d.proofs.map((p, i) =>
        '<div class="proof-row"><span class="sg-num">' + (i + 1) + '.</span>' +
        '<input type="text" data-draft-proof-label="' + i + '" value="' + esc(p.label) + '" placeholder="Proof ' + (i + 1) + ' label" />' +
        '<select data-draft-proof-type="' + i + '">' +
          '<option value="screenshot"' + (p.type === "screenshot" ? " selected" : "") + ">Screenshot</option>" +
          '<option value="text"' + (p.type === "text" ? " selected" : "") + ">Text</option></select>" +
        (i > 0 ? '<button type="button" class="btn ghost small-btn" data-action="remove-proof" data-index="' + i + '">✕</button>' : "") +
        "</div>").join("");
      return '<section class="card sg-post">' +
        '<section class="sg-section">' + sgHead("Job title and detail") +
          '<label class="field">Title<input type="text" data-draft="title" value="' + esc(d.title) + '" placeholder="Task title" /></label>' +
          '<label class="field">Detail<textarea data-draft="description" placeholder="Task detail">' + esc(d.description) + "</textarea></label>" +
        "</section>" +
        '<section class="sg-section">' + sgHead("Category") +
          '<label class="field">Category<select data-draft="category">' +
            categoryOptionsHtml(d.category) + "</select></label>" +
        "</section>" +
        '<section class="sg-section">' + sgHead("What steps should workers follow to complete your task?") + sgSteps +
          (d.taskSteps.length < 10
            ? '<button type="button" class="btn secondary small-btn sg-add" data-action="add-step">+ Add Step</button>' : "") +
        "</section>" +
        '<section class="sg-section">' + sgHead("Required proof that task was finished?") + sgProofs +
          '<button type="button" class="btn secondary small-btn sg-add" data-action="add-proof">+ Add Proof</button>' +
        "</section>" +
        '<section class="sg-section">' + sgHead("Job Settings") +
          '<label class="field">Workers needed<span class="hint">25–5000</span>' +
            '<input type="number" data-draft="workerCount" min="25" max="5000" step="1" inputmode="numeric" value="' + esc(d.workerCount) + '" /></label>' +
          '<label class="field">Workers will earn<input type="text" value="$0.10 (fixed)" readonly /></label>' +
          '<label class="field">Max Pos/Freelancer<span class="hint">1–50</span>' +
            '<input type="number" data-draft="maxPos" min="1" max="50" step="1" inputmode="numeric" value="' + esc(d.maxPos) + '" /></label>' +
          '<label class="field">Auto-approve after (days)<span class="hint">1–7 days</span>' +
            '<input type="number" data-draft="autoApproveDays" min="1" max="7" step="1" inputmode="numeric" value="' + esc(d.autoApproveDays) + '" /></label>' +
          holdBox +
          (!isTemplateMode()
            ? '<label class="check-row"><input type="checkbox" data-draft-check="saveTemplate"' +
              (d.saveTemplate ? " checked" : "") + " /> Also save this job as a template</label>"
            : "") +
        "</section>" +
        '<div class="row" style="margin-top:16px">' +
          '<button class="btn ghost" data-action="form-cancel" style="flex:1">CANCEL</button>' +
          '<button class="btn" data-action="submit-post-form" style="flex:1" ' + (S.busy ? "disabled" : "") + ">" +
          submitLabel + "</button></div></section>";
    }
    // SproutGigs-style Admin Post Task page (restyle only — same
    // fields, data-draft attributes, actions and posting logic).
    const sgSteps = d.taskSteps.map((s, i) =>
      '<div class="step-row"><span class="sg-num">' + (i + 1) + '.</span>' +
      '<input type="text" data-draft-step="' + i + '" value="' + esc(s) + '" placeholder="Step ' + (i + 1) + '" />' +
      (i > 0 ? '<button type="button" class="btn ghost small-btn" data-action="remove-step" data-index="' + i + '">✕</button>' : "") +
      "</div>").join("");
    const sgProofs = d.proofs.map((p, i) =>
      '<div class="proof-row"><span class="sg-num">' + (i + 1) + '.</span>' +
      '<input type="text" data-draft-proof-label="' + i + '" value="' + esc(p.label) + '" placeholder="Proof ' + (i + 1) + ' label" />' +
      '<select data-draft-proof-type="' + i + '">' +
        '<option value="screenshot"' + (p.type === "screenshot" ? " selected" : "") + ">Screenshot</option>" +
        '<option value="text"' + (p.type === "text" ? " selected" : "") + ">Text</option></select>" +
      (i > 0 ? '<button type="button" class="btn ghost small-btn" data-action="remove-proof" data-index="' + i + '">✕</button>' : "") +
      "</div>").join("");
    return '<section class="card sg-post">' +
      '<section class="sg-section">' + sgHead("Job title and detail") +
        '<label class="field">Title<input type="text" data-draft="title" value="' + esc(d.title) + '" placeholder="Task title" /></label>' +
        '<label class="field">Detail<textarea data-draft="description" placeholder="Task detail">' + esc(d.description) + "</textarea></label>" +
      "</section>" +
      '<section class="sg-section">' + sgHead("Category") +
        '<label class="field">Category<select data-draft="category">' +
          categoryOptionsHtml(d.category) + "</select></label>" +
      "</section>" +
      '<section class="sg-section">' + sgHead("What steps should workers follow to complete your task?") + sgSteps +
        (d.taskSteps.length < 10
          ? '<button type="button" class="btn secondary small-btn sg-add" data-action="add-step">+ Add Step</button>' : "") +
      "</section>" +
      '<section class="sg-section">' + sgHead("Required proof that task was finished?") + sgProofs +
        '<button type="button" class="btn secondary small-btn sg-add" data-action="add-proof">+ Add Proof</button>' +
      "</section>" +
      '<section class="sg-section">' + sgHead("Job Settings") +
        '<label class="field">Workers needed<span class="hint">1–5000</span>' +
          '<input type="number" data-draft="workerCount" min="1" max="5000" step="1" inputmode="numeric" value="' + esc(d.workerCount) + '" /></label>' +
        '<label class="field">Workers will earn ($)<span class="hint">$0–$55</span>' +
          '<input type="number" data-draft="reward" min="0" max="55" step="0.01" inputmode="decimal" placeholder="10" value="' + esc(d.reward) + '" /></label>' +
        '<label class="field">Max Pos/Freelancer<input type="number" value="1" readonly /></label>' +
        '<label class="field">Auto-approve after (days)<span class="hint">1–7 days</span>' +
          '<input type="number" data-draft="autoApproveDays" min="1" max="7" step="1" inputmode="numeric" value="' + esc(d.autoApproveDays) + '" /></label>' +
        holdBox +
        (!isTemplateMode()
          ? '<label class="check-row"><input type="checkbox" data-draft-check="saveTemplate"' +
            (d.saveTemplate ? " checked" : "") + " /> Also save this job as a template</label>"
          : "") +
      "</section>" +
      '<div class="row" style="margin-top:16px">' +
        '<button class="btn ghost" data-action="form-cancel" style="flex:1">CANCEL</button>' +
        '<button class="btn" data-action="submit-post-form" style="flex:1" ' + (S.busy ? "disabled" : "") + ">" +
        submitLabel + "</button></div></section>";
  }

  function cleanDraft() {
    const d = S.draft;
    const admin = d.kind === "admin";
    const title = String(d.title || "").trim();
    if (!title) throw new Error("Title likho.");
    const workers = Number(d.workerCount);
    const minW = admin ? 1 : 25;
    if (!Number.isInteger(workers) || workers < minW || workers > 5000)
      throw new Error("Workers needed " + minW + "–5000 ke darmiyan rakho.");
    const maxPos = admin ? 1 : Number(d.maxPos);
    if (!admin && (!Number.isInteger(maxPos) || maxPos < 1 || maxPos > 50))
      throw new Error("Max Pos/Freelancer 1–50 ke darmiyan rakho.");
    const autoDays = Number(d.autoApproveDays);
    if (!Number.isInteger(autoDays) || autoDays < 1 || autoDays > 7)
      throw new Error("Auto-approve 1–7 days ke darmiyan rakho.");
    const reward = admin ? round2(d.reward) : 0.10;
    if (admin && (!(reward >= 0) || reward > 55))
      throw new Error("Reward $0–$55 ke darmiyan rakho.");
    const steps = d.taskSteps.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 10);
    const proofs = d.proofs.map((p, i) => ({
      label: String(p.label || "").trim() || ("Proof " + (i + 1)),
      type: p.type === "text" ? "text" : "screenshot",
      required: true,
    }));
    if (!proofs.length) throw new Error("Kam az kam ek required proof rakho.");
    return {
      title, description: String(d.description || "").trim(),
      category: normalizeCategory(d.category),
      taskSteps: steps, proofs, workerCount: workers, reward, maxPos,
      autoApproveDays: autoDays,
    };
  }
  const templateDoc = (f, kind) => ({
    ownerUid: S.user.uid, kind, title: f.title, description: f.description,
    category: f.category, taskSteps: f.taskSteps, proofs: f.proofs,
    workerCount: f.workerCount, reward: f.reward, maxPos: f.maxPos,
    autoApproveDays: f.autoApproveDays,
  });

  async function submitPostForm() {
    if (S.busy || !S.draft) return;
    const d = S.draft;
    let f;
    try { f = cleanDraft(); } catch (err) { return toast(err.message); }
    S.busy = true; render();
    try {
      if (isTemplateMode()) {
        if (d.mode === "template-edit" && d.templateId) {
          await db.collection("job_templates").doc(d.templateId).update({ ...templateDoc(f, d.kind), updatedAt: TS() });
          toast("Template save ho gaya.");
        } else {
          await db.collection("job_templates").add({ ...templateDoc(f, d.kind), createdAt: TS(), updatedAt: TS() });
          toast("Template ban gaya.");
        }
        S.templatesContext = d.kind;
        S.draft = null;
        await loadAll();
        S.page = { name: "templates" };
        if (S.tab === "admin") S.adminSection = "templates";
      } else if (d.kind === "admin") {
        if (!isAdminUser()) throw new Error("Sirf admin admin-task post kar sakta hai.");
        await db.collection("tasks").add({
          ...f, postedBy: "", createdByAdmin: S.user.uid, status: "active",
          escrowHeld: 0, commissionHold: 0, platformFee: 0, approvedCount: 0,
          createdAt: TS(), updatedAt: TS(),
        });
        if (d.saveTemplate) {
          await db.collection("job_templates").add({ ...templateDoc(f, "admin"), createdAt: TS(), updatedAt: TS() });
        }
        toast("Admin task post ho gaya.");
        S.draft = null;
        await loadAll();
        S.tab = "admin"; openMyJobsSilent("admin");
      } else {
        const hold = posterHold(f.workerCount);
        const taskRef = db.collection("tasks").doc();
        const tplRef = d.saveTemplate ? db.collection("job_templates").doc() : null;
        await db.runTransaction(async (tx) => {
          const userRef = db.collection("users").doc(S.user.uid);
          const snap = await tx.get(userRef);
          if (!snap.exists) throw new Error("Profile nahi mila.");
          const balance = Number(snap.data().mainBalance) || 0;
          if (balance < hold) {
            throw new Error("Balance kam hai — is task ke liye " + money(hold) +
              " hold chahiye, balance " + money(balance) + " hai. Pehle deposit karo.");
          }
          tx.update(userRef, { mainBalance: round2(balance - hold), updatedAt: TS() });
          tx.set(taskRef, {
            ...f, postedBy: S.user.uid, status: "active",
            escrowHeld: round2(f.workerCount * 0.10),
            commissionHold: round2(f.workerCount * 0.01),
            platformFee: 1, approvedCount: 0, createdAt: TS(), updatedAt: TS(),
          });
          if (tplRef) tx.set(tplRef, { ...templateDoc(f, "poster"), createdAt: TS(), updatedAt: TS() });
        });
        toast("Task post ho gaya — " + money(hold) + " hold ho gaya.");
        S.draft = null;
        await loadAll();
        openMyJobsSilent("poster");
      }
    } catch (err) {
      toast((err && err.message) || "Save nahi ho saka.");
    } finally {
      S.busy = false; render();
    }
  }
  function openMyJobsSilent(kind) {
    S.jobsKind = kind; resetJobFilters(); S.page = { name: "my-jobs" };
    if (S.tab === "admin" && kind === "admin") S.adminSection = "jobs";
  }

  // --------------------------------------------------------------- my jobs
  const jobGroup = (t) => {
    const st = String(t.status || "active").toLowerCase();
    const total = workerCount(t);
    const approved = approvedCount(t);
    if (st === "finished" || st === "completed" || (total > 0 && Number.isFinite(approved) && approved >= total))
      return "finished";
    if (CLOSED_STATUSES.includes(st)) return "closed";
    return "running";
  };
  const jobPill = (t) => {
    const g = jobGroup(t);
    const st = String(t.status || "").toLowerCase();
    const label = g === "running" ? "Running" : g === "finished" ? "Finished"
      : st === "hidden" ? "Hidden" : "Closed early";
    return '<span class="pill job-' + g + '">' + label + "</span>";
  };
  const jobsBase = (kind) => kind === "admin"
    ? S.tasks.filter((t) => !t.postedBy)
    : S.tasks.filter((t) => t.postedBy === S.user.uid);

  function jobsListHtml(kind) {
    const q = S.jobSearch.trim().toLowerCase();
    let list = jobsBase(kind).filter((t) => {
      if (S.jobStatusFilter !== "all" && jobGroup(t) !== S.jobStatusFilter) return false;
      if (S.jobCategoryFilter !== "all" && taskCategory(t) !== S.jobCategoryFilter) return false;
      if (q && !String(t.title || "").toLowerCase().includes(q)) return false;
      return true;
    });
    list = list.slice().sort((a, b) => S.jobSort === "updated"
      ? (tsValue(b.updatedAt) || tsValue(b.createdAt)) - (tsValue(a.updatedAt) || tsValue(a.createdAt))
      : byNewest(a, b));
    if (!list.length) return '<div class="card empty">Koi job match nahi hui.</div>';
    return list.map((t) => {
      const g = jobGroup(t);
      const total = workerCount(t);
      const approved = approvedCount(t);
      const escrowLeft = kind === "poster"
        ? round2((Number(t.escrowHeld) || 0) + (Number(t.commissionHold) || 0)) : 0;
      return '<article class="card"><div class="row spread"><strong>' + esc(t.title || "Task") + "</strong>" +
        jobPill(t) + "</div>" +
        '<div class="row wrap" style="margin-top:6px">' + categoryBadge(t) +
        '<span class="small muted">' + money(t.reward) + " × " + (total || "—") + " workers</span>" +
        (total ? '<span class="small muted">Approved ' + (Number.isFinite(approved) ? approved : 0) + "/" + total + "</span>" : "") +
        (kind === "poster" ? '<span class="small muted">Escrow left ' + money(escrowLeft) + "</span>" : "") +
        '<span class="small muted">' + esc(fmtDate(t.createdAt)) + "</span></div>" +
        '<div class="job-actions">' +
          '<button class="btn ghost small-btn" data-action="edit-job" data-id="' + esc(t.id) + '" data-kind="' + kind + '">Edit</button>' +
          (g === "running"
            ? '<button class="btn ghost small-btn" data-action="close-job" data-id="' + esc(t.id) + '" data-kind="' + kind + '">Close early</button>' : "") +
          (g !== "running"
            ? '<button class="btn ghost small-btn" data-action="repost-job" data-id="' + esc(t.id) + '" data-kind="' + kind + '">Repost</button>' : "") +
          '<button class="btn ghost small-btn" data-action="save-template" data-id="' + esc(t.id) + '" data-kind="' + kind + '">Save as Template</button>' +
          '<button class="btn ghost small-btn danger-text" data-action="delete-job" data-id="' + esc(t.id) + '" data-kind="' + kind + '">Delete</button>' +
        "</div></article>";
    }).join("");
  }

  function jobsHtml(kind) {
    const base = jobsBase(kind);
    const gc = { all: base.length, running: 0, finished: 0, closed: 0 };
    base.forEach((t) => { gc[jobGroup(t)]++; });
    return '<section class="list">' +
      (kind === "poster"
        ? '<button class="btn secondary block" data-action="open-poster-review">Submissions for your tasks (' +
          S.posterSubmissions.filter((s) => normStatus(s) === "pending").length + " pending)</button>"
        : "") +
      chipsHtml("job-status", [
        ["all", "All Jobs", gc.all], ["running", "Running", gc.running],
        ["finished", "Finished", gc.finished], ["closed", "Closed early/Hidden", gc.closed],
      ], S.jobStatusFilter) +
      categoryChipsHtml("job-category", base, S.jobCategoryFilter) +
      '<div class="row"><input type="search" id="job-search" placeholder="Job title search karo" value="' +
        esc(S.jobSearch) + '" style="flex:1" />' +
      '<select id="job-sort" style="width:auto"><option value="newest"' +
        (S.jobSort === "newest" ? " selected" : "") + '>Newest</option><option value="updated"' +
        (S.jobSort === "updated" ? " selected" : "") + ">Last updated</option></select></div>" +
      '<div class="list" id="jobs-list">' + jobsListHtml(kind) + "</div></section>";
  }

  async function saveTemplateFromJob(task, kind) {
    const f = {
      title: task.title || "", description: task.description || "",
      category: taskCategory(task), taskSteps: taskSteps(task),
      proofs: proofRequirements(task).map((p) => ({ label: p.label, type: p.type, required: true })),
      workerCount: workerCount(task) || (kind === "admin" ? 1 : 25),
      reward: kind === "admin" ? (Number(task.reward) || 0) : 0.10,
      maxPos: kind === "admin" ? 1 : (Number(task.maxPos) || 1),
      autoApproveDays: Number(task.autoApproveDays) || 7,
    };
    await db.collection("job_templates").add({
      ...templateDoc(f, kind), createdAt: TS(), updatedAt: TS(),
    });
    toast("Template save ho gaya.");
    await loadAll(); render();
  }

  async function closeOrDeleteJob(taskId, isDelete) {
    const task = taskById(taskId);
    if (!task || S.busy) return;
    const isPoster = task.postedBy === S.user.uid;
    const isAdminTask = !task.postedBy;
    if (!isPoster && !(isAdminTask && isAdminUser())) return toast("Ye job tumhari nahi hai.");
    S.busy = true; render();
    try {
      const pendSnap = await db.collection("task_submissions").where("taskId", "==", taskId).get();
      const pending = docsOf(pendSnap).filter((s) => normStatus(s) === "pending");
      let refund = 0;
      await db.runTransaction(async (tx) => {
        const taskRef = db.collection("tasks").doc(taskId);
        const tSnap = await tx.get(taskRef);
        if (!tSnap.exists) throw new Error("Job nahi mili.");
        const t = tSnap.data();
        if (isPoster) {
          refund = round2((Number(t.escrowHeld) || 0) + (Number(t.commissionHold) || 0));
          if (refund > 0) {
            const userRef = db.collection("users").doc(S.user.uid);
            const uSnap = await tx.get(userRef);
            if (!uSnap.exists) throw new Error("Profile nahi mila.");
            tx.update(userRef, { mainBalance: round2((Number(uSnap.data().mainBalance) || 0) + refund), updatedAt: TS() });
          }
        }
        if (isDelete) tx.delete(taskRef);
        else tx.update(taskRef, { status: "closed", escrowHeld: 0, commissionHold: 0, updatedAt: TS() });
      });
      // Reject pending submissions + notify workers (chunked batches).
      for (let i = 0; i < pending.length; i += 200) {
        const batch = db.batch();
        pending.slice(i, i + 200).forEach((s) => {
          batch.update(db.collection("task_submissions").doc(s.id), { status: "rejected", updatedAt: TS() });
          batch.set(db.collection("notifications").doc(), {
            uid: s.uid, title: "Task closed",
            message: '"' + (task.title || "Task") + '" band ho gaya hai, is liye tumhari pending submission reject ho gayi.',
            read: false, createdAt: TS(),
          });
        });
        await batch.commit();
      }
      toast(isDelete
        ? "Job delete ho gayi" + (refund > 0 ? " — " + money(refund) + " refund ho gaya." : ".")
        : "Job close ho gayi" + (refund > 0 ? " — " + money(refund) + " refund ho gaya." : "."));
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Job update nahi ho saki.");
    } finally { S.busy = false; render(); }
  }

  function editJobSheetHtml() {
    const task = taskById(S.sheet.id) || {};
    return "<h2>Edit job</h2>" +
      '<p class="muted small">Sirf title aur detail change hogi — time, reward aur escrow waisa hi rahega.</p>' +
      '<label class="field">Title<input type="text" id="edit-job-title" value="' + esc(task.title || "") + '" /></label>' +
      '<label class="field">Detail<textarea id="edit-job-desc">' + esc(task.description || "") + "</textarea></label>" +
      '<div class="row" style="margin-top:16px"><button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn" data-action="save-edit-job" data-id="' + esc(S.sheet.id) + '" style="flex:1" ' +
      (S.busy ? "disabled" : "") + ">SAVE</button></div>";
  }
  function confirmSheetHtml() {
    return "<h2>" + esc(S.sheet.title) + "</h2><p class=\"muted\">" + esc(S.sheet.message) + "</p>" +
      '<div class="row" style="margin-top:16px"><button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn danger-btn" data-action="confirm-yes" style="flex:1" ' +
      (S.busy ? "disabled" : "") + ">" + esc(S.sheet.confirmLabel || "Confirm") + "</button></div>";
  }

  // ---------------------------------------------------------- poster review
  function posterReviewHtml() {
    const list = S.posterSubmissions;
    const shown = filterByStatus(list, S.posterReviewFilter);
    const cards = shown.map((s) =>
      '<article class="card"><div class="row spread"><strong>' + esc(submissionTaskTitle(s)) + "</strong>" +
      statusPill(s.status) + "</div>" +
      '<div class="small">' + esc(personLabel(s.uid, s)) + "</div>" +
      '<div class="small muted">' + esc(fmtDate(s.createdAt)) +
      (s.reward != null ? " · " + money(s.reward) : "") + "</div>" + proofMediaHtml(s) +
      (normStatus(s) === "pending"
        ? '<div class="row" style="margin-top:12px">' +
          '<button class="btn ghost" data-action="poster-decide" data-id="' + esc(s.id) + '" data-decision="reject" style="flex:1" ' + (S.busy ? "disabled" : "") + ">Reject</button>" +
          '<button class="btn success-btn" data-action="poster-decide" data-id="' + esc(s.id) + '" data-decision="approve" style="flex:1" ' + (S.busy ? "disabled" : "") + ">Approve</button></div>"
        : "") + "</article>").join("");
    return '<section class="list">' + reviewChipsHtml("poster-review", list, S.posterReviewFilter) +
      (cards || '<div class="card empty">Is filter mein koi submission nahi.</div>') + "</section>";
  }
  async function posterDecide(id, decision) {
    if (S.busy) return;
    S.busy = true; render();
    try {
      const r = await apiPost("/api/poster-settle", { submissionId: id, decision });
      toast(decision === "approve"
        ? "Approved — worker ko " + money(r.workerReward) + " mila" +
          (Number(r.commission) > 0 ? ", commission " + money(r.commission) : "") +
          (r.taskClosed ? ". Task complete/close ho gaya." : ".")
        : "Submission reject ho gayi — slot free ho gaya.");
      await loadAll();
    } catch (err) {
      apiErrorToast(err, "Review nahi ho saka.");
      if (err && err.status === 409) await loadAll();
    } finally { S.busy = false; render(); }
  }

  // -------------------------------------------------------------- templates
  function templatesListHtml() {
    const q = S.templateSearch.trim().toLowerCase();
    let list = S.templates.filter((t) => !q || String(t.title || "").toLowerCase().includes(q));
    list = list.slice().sort((a, b) => {
      if (S.templateSort === "title") return String(a.title || "").localeCompare(String(b.title || ""));
      if (S.templateSort === "newest") return byNewest(a, b);
      return (tsValue(b.updatedAt) || tsValue(b.createdAt)) - (tsValue(a.updatedAt) || tsValue(a.createdAt));
    });
    if (!list.length) {
      return '<div class="card empty">Abhi koi template nahi hai — yahan "+ NEW TEMPLATE" se banao, ' +
        'task post karte waqt "Also save this job as a template" tick karo, ya kisi job ke menu se "Save as Template" karo.</div>';
    }
    return list.map((t) => {
      const kind = t.kind === "admin" ? "admin" : "poster";
      const blocked = kind === "admin" && !isAdminUser();
      return '<article class="card"><div class="row spread"><strong>' + esc(t.title || "Template") + "</strong>" +
        '<span class="badge">' + (kind === "admin" ? "Admin" : "Poster") + "</span></div>" +
        '<div class="row wrap" style="margin-top:6px"><span class="badge">' + categoryLabel(taskCategory(t)) + "</span>" +
        '<span class="small muted">' + (workerCount(t) || "—") + " workers · " + money(t.reward) + " each</span>" +
        '<span class="small muted">Updated ' + esc(fmtDate(t.updatedAt || t.createdAt)) + "</span></div>" +
        (blocked ? '<p class="small muted">Admin template sirf admin use kar sakta hai.</p>' : "") +
        '<div class="job-actions">' +
          '<button class="btn small-btn" data-action="use-template" data-id="' + esc(t.id) + '"' + (blocked ? " disabled" : "") + ">Use template</button>" +
          '<button class="btn ghost small-btn" data-action="edit-template" data-id="' + esc(t.id) + '">Edit</button>' +
          '<button class="btn ghost small-btn danger-text" data-action="delete-template" data-id="' + esc(t.id) + '">Delete</button>' +
        "</div></article>";
    }).join("");
  }
  function templatesHtml() {
    return '<section class="list">' +
      '<button class="btn block" data-action="new-template">+ NEW TEMPLATE</button>' +
      '<div class="small muted">' + S.templates.length + (S.templates.length === 1 ? " template" : " templates") + "</div>" +
      '<div class="row"><input type="search" id="template-search" placeholder="Template search karo" value="' +
        esc(S.templateSearch) + '" style="flex:1" />' +
      '<label class="small muted">Sort by <select id="template-sort" style="width:auto">' +
        '<option value="updated"' + (S.templateSort === "updated" ? " selected" : "") + ">Last updated</option>" +
        '<option value="newest"' + (S.templateSort === "newest" ? " selected" : "") + ">Newest</option>" +
        '<option value="title"' + (S.templateSort === "title" ? " selected" : "") + ">Title</option></select></label></div>" +
      '<div class="list" id="templates-list">' + templatesListHtml() + "</div></section>";
  }

  // --------------------------------------------------------- admin / staff
  const adminTaskSubmissions = () => S.staff.submissions.filter((s) => {
    const t = taskById(s.taskId);
    if (t) return !t.postedBy;
    return s.posterUid === "";
  });

  function staffCardHtml(kind, item) {
    let head = "", meta = "";
    if (kind === "submission") {
      head = submissionTaskTitle(item);
      meta = personLabel(item.uid, item) + " · " + fmtDate(item.createdAt) +
        (item.reward != null ? " · " + money(item.reward) : "");
    } else if (kind === "deposit") {
      head = "Deposit · " + money(item.amount);
      meta = personLabel(item.uid, item) + " · " + (item.method || "") +
        (item.reference ? " · Ref: " + item.reference : "") + " · " + fmtDate(item.createdAt);
    } else {
      head = "Withdraw · " + money(item.amount);
      meta = personLabel(item.uid, item) + " · " + (item.method || "") +
        (item.account ? " · " + item.account : "") + " · " + fmtDate(item.createdAt);
    }
    return '<article class="card"><div class="row spread"><strong>' + esc(head) + "</strong>" +
      statusPill(item.status) + '</div><div class="small muted">' + esc(meta) + "</div>" +
      proofMediaHtml(item) +
      (normStatus(item) === "pending"
        ? '<div class="row" style="margin-top:12px">' +
          '<button class="btn ghost" data-action="staff-decide" data-kind="' + kind + '" data-id="' + esc(item.id) + '" data-decision="reject" style="flex:1" ' + (S.busy ? "disabled" : "") + ">Reject</button>" +
          '<button class="btn success-btn" data-action="staff-decide" data-kind="' + kind + '" data-id="' + esc(item.id) + '" data-decision="approve" style="flex:1" ' + (S.busy ? "disabled" : "") + ">Approve</button></div>"
        : "") + "</article>";
  }
  function staffQueueHtml(title, kind, list, filter) {
    const shown = filterByStatus(list, filter);
    return '<section><h2 style="margin:0 0 10px">' + esc(title) + "</h2>" +
      reviewChipsHtml("staff-" + kind, list, filter) +
      '<div class="list" style="margin-top:10px">' +
      (shown.length ? shown.map((x) => staffCardHtml(kind, x)).join("")
        : '<div class="card empty">Is filter mein kuch nahi.</div>') + "</div></section>";
  }
  function reviewQueuesHtml() {
    return staffQueueHtml("Task submissions (admin tasks)", "submission", adminTaskSubmissions(), S.staffSubFilter) +
      staffQueueHtml("Deposits", "deposit", S.staff.deposits, S.staffDepFilter) +
      staffQueueHtml("Withdrawals", "withdrawal", S.staff.withdraws, S.staffWdFilter);
  }
  async function staffDecide(kind, id, decision) {
    if (S.busy) return;
    S.busy = true; render();
    try {
      await apiPost("/api/staff-review", { kind, id, decision });
      toast((decision === "approve" ? "Approved" : "Rejected") + " — " + kind + ".");
      await loadAll();
    } catch (err) {
      apiErrorToast(err, "Review nahi ho saka.");
      if (err && err.status === 409) await loadAll();
    } finally { S.busy = false; render(); }
  }

  function allSubmissionsHtml() {
    const list = S.staff.submissions;
    const shown = filterByStatus(list, S.allSubsFilter);
    const cards = shown.map((s) =>
      '<article class="card"><div class="row spread"><strong>' + esc(submissionTaskTitle(s)) + "</strong>" +
      statusPill(s.status) + "</div>" +
      '<div class="small">' + esc(personLabel(s.uid, s)) + "</div>" +
      '<div class="small muted">' + esc(fmtDate(s.createdAt)) +
      (s.reward != null ? " · " + money(s.reward) : "") + "</div>" + proofMediaHtml(s) + "</article>").join("");
    return '<section class="list"><h2 style="margin:0">All submissions / Proofs</h2>' +
      reviewChipsHtml("all-subs", list, S.allSubsFilter) +
      (cards || '<div class="card empty">Koi submission nahi.</div>') + "</section>";
  }

  function usersListHtml() {
    const q = S.usersSearch.trim().toLowerCase();
    const shown = S.staff.users.filter((u) => {
      if (S.usersFilter === "upgraded" && !u.upgradeStatus) return false;
      if (S.usersFilter === "not-upgraded" && u.upgradeStatus) return false;
      if (q && !((u.name || "") + " " + (u.email || "")).toLowerCase().includes(q)) return false;
      return true;
    });
    if (!shown.length) return '<div class="card empty">Koi user match nahi hua.</div>';
    return shown.map((u) => {
      const self = u.id === S.user.uid;
      return '<article class="card"><div class="row spread"><strong>' + esc(u.name || "Member") + "</strong>" +
        '<span class="reward">' + money(u.mainBalance) + "</span></div>" +
        '<div class="small" style="word-break:break-all">' + esc(u.email || "") + "</div>" +
        '<div class="row wrap" style="margin-top:6px">' +
          (u.upgradeStatus ? '<span class="badge upgraded">★ Upgraded</span>' : "") +
          (u.isEmployee ? '<span class="badge">Employee</span>' : "") +
          (u.isAdmin ? '<span class="badge">Admin</span>' : "") +
          (self ? '<span class="small muted">(you)</span>' : "") + "</div>" +
        '<div class="row" style="margin-top:10px"><input type="number" step="0.01" inputmode="decimal" ' +
          'id="adj-amount-' + esc(u.id) + '" placeholder="+/- amount" style="flex:1" />' +
          '<input type="text" id="adj-note-' + esc(u.id) + '" placeholder="Note" style="flex:1" /></div>' +
        '<div class="job-actions">' +
          '<button class="btn secondary small-btn" data-action="adjust-balance" data-id="' + esc(u.id) + '"' + (S.busy ? " disabled" : "") + ">Adjust balance</button>" +
          '<button class="btn ghost small-btn" data-action="toggle-employee" data-id="' + esc(u.id) + '"' +
            ((self || u.isAdmin || S.busy) ? " disabled" : "") + ">" +
            (u.isEmployee ? "Remove employee" : "Make employee") + "</button>" +
        "</div></article>";
    }).join("");
  }
  function usersHtml() {
    const list = S.staff.users;
    const counts = {
      all: list.length,
      upgraded: list.filter((u) => u.upgradeStatus).length,
      "not-upgraded": list.filter((u) => !u.upgradeStatus).length,
    };
    return '<section class="list"><h2 style="margin:0">Users</h2>' +
      chipsHtml("users", [
        ["all", "All", counts.all], ["upgraded", "Upgraded", counts.upgraded],
        ["not-upgraded", "Not upgraded", counts["not-upgraded"]],
      ], S.usersFilter) +
      '<input type="search" id="users-search" placeholder="Naam ya email search karo" value="' + esc(S.usersSearch) + '" />' +
      '<div class="list" id="users-list">' + usersListHtml() + "</div></section>";
  }
  async function adjustBalance(uid) {
    if (S.busy) return;
    const amount = round2((document.getElementById("adj-amount-" + uid) || {}).value);
    const note = ((document.getElementById("adj-note-" + uid) || {}).value || "").trim();
    if (!amount) return toast("Amount likho (masalan 1 ya -1).");
    S.busy = true; render();
    try {
      let newBalance = 0;
      await db.runTransaction(async (tx) => {
        const ref = db.collection("users").doc(uid);
        const snap = await tx.get(ref);
        if (!snap.exists) throw new Error("User nahi mila.");
        newBalance = round2((Number(snap.data().mainBalance) || 0) + amount);
        if (newBalance < 0) throw new Error("Balance negative nahi ho sakta.");
        tx.update(ref, { mainBalance: newBalance, updatedAt: TS() });
      });
      await notifyUser(uid, "Balance updated",
        "Admin ne tumhara balance " + (amount > 0 ? "+" : "") + money(amount) +
        " adjust kiya. Naya balance " + money(newBalance) + "." + (note ? " Note: " + note : ""));
      toast("Balance adjust ho gaya — naya balance " + money(newBalance) + ".");
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Balance adjust nahi ho saka.");
    } finally { S.busy = false; render(); }
  }
  async function toggleEmployee(uid) {
    if (S.busy || uid === S.user.uid) return;
    const u = staffUser(uid);
    if (!u || u.isAdmin) return;
    S.busy = true; render();
    try {
      await db.collection("users").doc(uid).update({ isEmployee: !u.isEmployee, updatedAt: TS() });
      await notifyUser(uid, u.isEmployee ? "Employee role removed" : "You are now an employee",
        u.isEmployee ? "Tumhara employee role hata diya gaya hai."
          : "Ab tum Admin tab mein review queues dekh sakte ho.");
      toast(u.isEmployee ? "Employee role hata diya." : "Employee bana diya.");
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Role change nahi ho saka.");
    } finally { S.busy = false; render(); }
  }

  function settingsHtml() {
    const s = S.settings || {};
    const cfg = S.serverConfig || {};
    const val = (k, dflt) => (typeof s[k] === "number" ? s[k] : dflt);
    const str = (k) => esc(typeof s[k] === "string" ? s[k] : "");
    const cfgLine = (label, on, testMode) =>
      '<div class="row spread small" style="padding:4px 0"><span>' + label + "</span><span>" +
      (on ? '<span class="badge">Configured' + (testMode ? " · test mode" : "") + "</span>"
          : '<span class="muted">Not set (server .env)</span>') + "</span></div>";
    return '<section class="card"><h2>Settings</h2>' +
      '<label class="field">Minimum withdrawal ($)<input type="number" id="set-minWithdrawal" min="0" step="0.01" inputmode="decimal" value="' + val("minWithdrawal", 1) + '" /></label>' +
      '<label class="field">Upgrade fee ($)<input type="number" id="set-upgradeFee" min="0" step="0.01" inputmode="decimal" value="' + val("upgradeFee", 1) + '" /></label>' +
      '<label class="field">Referral bonus ($)<input type="number" id="set-referralBonus" min="0" step="0.01" inputmode="decimal" value="' + val("referralBonus", 1) + '" /></label>' +
      '<label class="field">Pending Approval Timer — auto-approve after (hours)' +
        '<span class="hint">Sirf deposits aur admin-task submissions par — withdrawals par kabhi nahi. Sweep ab server par chalti hai (Phase 3), app band ho tab bhi.</span>' +
        '<input type="number" id="set-autoApproveHours" min="0" step="1" inputmode="numeric" value="' + val("autoApproveHours", 24) + '" /></label>' +
      '<label class="field">Auto logout after (minutes)<span class="hint">0 = off. Itni dair koi activity na ho to user logout ho jayega.</span>' +
        '<input type="number" id="set-autoLogoutMinutes" min="0" step="1" inputmode="numeric" value="' + val("autoLogoutMinutes", 0) + '" /></label>' +

      '<h3 class="form-h">Auto deposit gateways</h3>' +
      '<p class="muted small">Gateway keys yahan nahi dalti — woh sirf server ki .env mein hoti hain. Neeche sirf rate aur public settings hain.</p>' +
      cfgLine("Binance Pay", cfg.binancePayConfigured, cfg.binancePayTestMode) +
      cfgLine("Easypaisa", cfg.easypaisaConfigured, cfg.easypaisaTestMode) +
      cfgLine("USDT auto withdraw (hot wallet)", cfg.usdtAutoWithdrawConfigured, false) +
      cfgLine("Service account (server settlements/push)", cfg.serviceAccountConfigured, false) +
      '<label class="field">PKR rate (Rs per $1)<span class="hint">Easypaisa auto deposit ke liye — masalan 280. 0 = abhi set nahi, Easypaisa auto deposit band rahega.</span>' +
        '<input type="number" id="set-pkrRate" min="0" step="0.01" inputmode="decimal" value="' + val("pkrRate", 0) + '" /></label>' +

      '<h3 class="form-h">USDT wallet</h3>' +
      '<label class="field">USDT network<select id="set-usdtNetwork">' +
        '<option value="bep20"' + (s.usdtNetwork !== "trc20" ? " selected" : "") + ">BEP20 (BNB Smart Chain)</option>" +
        '<option value="trc20"' + (s.usdtNetwork === "trc20" ? " selected" : "") + ">TRC20 (Tron)</option></select></label>" +
      '<label class="field">USDT receiving address<span class="hint">Users is address par USDT bhejenge (deposit). Khaali = USDT deposit band.</span>' +
        '<input type="text" id="set-usdtReceivingAddress" autocomplete="off" value="' + str("usdtReceivingAddress") + '" /></label>' +
      '<label class="field">USDT hot wallet address<span class="hint">Sirf address yahan — private key kabhi yahan/chat mein nahi, woh sirf server ki .env mein dalti hai. Hot wallet mein sirf chhota float rakho.</span>' +
        '<input type="text" id="set-usdtHotWalletAddress" autocomplete="off" value="' + str("usdtHotWalletAddress") + '" /></label>' +
      '<label class="field">Auto withdraw minimum ($)<input type="number" id="set-usdtAutoWithdrawMin" min="0" step="0.01" inputmode="decimal" value="' + val("usdtAutoWithdrawMin", 1) + '" /></label>' +

      '<h3 class="form-h">Push notifications (FCM)</h3>' +
      '<label class="field">FCM VAPID key (public key)<span class="hint">Firebase Console → Project settings → Cloud Messaging → Web Push certificates. Ye public key hai; service account server .env mein rehta hai.</span>' +
        '<input type="text" id="set-fcmVapidKey" autocomplete="off" value="' + str("fcmVapidKey") + '" /></label>' +

      '<h3 class="form-h">AdSense</h3>' +
      '<label class="field">AdSense publisher ID<span class="hint">Masalan ca-pub-xxxxxxxxxxxxxxxx. Khaali = Home/Tasks par koi ad banner nahi dikhega.</span>' +
        '<input type="text" id="set-adsensePublisherId" autocomplete="off" value="' + str("adsensePublisherId") + '" /></label>' +
      '<label class="field">AdSense slot ID<input type="text" id="set-adsenseSlotId" autocomplete="off" value="' + str("adsenseSlotId") + '" /></label>' +

      '<button class="btn block" data-action="save-settings" ' + (S.busy ? "disabled" : "") + ">Save settings</button></section>";
  }
  async function saveSettings() {
    if (S.busy) return;
    const num = (id) => Number((document.getElementById(id) || {}).value);
    const txt = (id) => String((document.getElementById(id) || {}).value || "").trim();
    const numbers = {
      minWithdrawal: num("set-minWithdrawal"), upgradeFee: num("set-upgradeFee"),
      referralBonus: num("set-referralBonus"), autoApproveHours: num("set-autoApproveHours"),
      autoLogoutMinutes: num("set-autoLogoutMinutes"),
      pkrRate: num("set-pkrRate"), usdtAutoWithdrawMin: num("set-usdtAutoWithdrawMin"),
    };
    for (const k of Object.keys(numbers)) {
      if (!(numbers[k] >= 0) || !Number.isFinite(numbers[k]))
        return toast("Settings mein sahi numbers likho (" + k + ").");
    }
    const network = txt("set-usdtNetwork");
    if (network !== "bep20" && network !== "trc20")
      return toast("USDT network BEP20 ya TRC20 select karo.");
    const data = {
      ...numbers,
      usdtNetwork: network,
      usdtReceivingAddress: txt("set-usdtReceivingAddress"),
      usdtHotWalletAddress: txt("set-usdtHotWalletAddress"),
      fcmVapidKey: txt("set-fcmVapidKey"),
      adsensePublisherId: txt("set-adsensePublisherId"),
      adsenseSlotId: txt("set-adsenseSlotId"),
      updatedAt: TS(),
    };
    S.busy = true; render();
    try {
      await db.collection("settings").doc("app").set(data, { merge: true });
      const { updatedAt, ...saved } = data;
      S.settings = { ...S.settings, ...saved };
      toast("Settings save ho gayin.");
      await loadAll(); // auto-logout re-arm + FCM register nayi settings se
    } catch (err) {
      toast((err && err.message) || "Settings save nahi huin.");
    } finally { S.busy = false; render(); }
  }
  function announcementHtml() {
    return '<section class="card"><h2>Announcement</h2>' +
      '<p class="muted small">Ye notification sab users ko jayegi.</p>' +
      '<label class="field">Title<input type="text" id="ann-title" placeholder="Announcement title" /></label>' +
      '<label class="field">Message<textarea id="ann-message" placeholder="Message"></textarea></label>' +
      '<button class="btn block" data-action="send-announcement" ' + (S.busy ? "disabled" : "") + ">Send announcement</button></section>";
  }
  async function sendAnnouncement() {
    if (S.busy) return;
    const title = ((document.getElementById("ann-title") || {}).value || "").trim();
    const message = ((document.getElementById("ann-message") || {}).value || "").trim();
    if (!title || !message) return toast("Title aur message dono likho.");
    S.busy = true; render();
    try {
      await db.collection("notifications").add({ uid: "", title, message, read: false, createdAt: TS() });
      // Push notification best-effort hai — fail ho to announcement phir bhi
      // app mein dikhegi, is liye error sirf console mein.
      try {
        const push = await apiPost("/api/push/announcement", { title, message });
        console.log("push announcement:", push);
      } catch (err) {
        console.warn("push announcement failed:", err && err.message);
      }
      toast("Announcement bhej di gayi.");
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Announcement nahi gayi.");
    } finally { S.busy = false; render(); }
  }

  // ------------------------------------------------------------------- auth
  function authView() {
    const mode = S.authMode;
    const title = mode === "signup" ? "Sign up" : mode === "forgot" ? "Forgot password" : "Login";
    return '<div class="auth-wrap">' +
      '<div class="auth-logo"><div class="mark">🌱</div><h1>Go Earn Vehari</h1>' +
      '<p class="muted small">Tasks karo, earn karo</p></div>' +
      '<section class="card"><h2>' + title + "</h2>" +
      (S.error ? '<div class="error">' + esc(S.error) + "</div>" : "") +
      (S.notice ? '<div class="notice">' + esc(S.notice) + "</div>" : "") +
      '<form id="auth-form">' +
      (mode === "signup"
        ? '<label class="field">Name<input type="text" id="auth-name" autocomplete="name" required /></label>'
        : "") +
      '<label class="field">Email<input type="email" id="auth-email" autocomplete="email" required value="' + esc(S.lastEmail || "") + '" /></label>' +
      (mode !== "forgot"
        ? '<label class="field">Password<input type="password" id="auth-password" autocomplete="' +
          (mode === "signup" ? "new-password" : "current-password") + '" required /></label>'
        : "") +
      (mode === "signup"
        ? '<label class="field">Referral code (optional)<input type="text" id="auth-ref" value="' +
          esc(refFromUrl()) + '" /></label>'
        : "") +
      '<button class="btn block" type="submit" ' + (S.busy ? "disabled" : "") + ">" +
        (mode === "signup" ? "Sign up" : mode === "forgot" ? "Reset email bhejo" : "Login") + "</button>" +
      "</form>" +
      '<div class="row spread" style="margin-top:14px">' +
        (mode !== "login" ? '<button class="link" data-action="auth-mode" data-mode="login">Login</button>' : "<span></span>") +
        (mode !== "signup" ? '<button class="link" data-action="auth-mode" data-mode="signup">Sign up</button>' : "") +
        (mode !== "forgot" ? '<button class="link" data-action="auth-mode" data-mode="forgot">Forgot password</button>' : "") +
      "</div></section></div>";
  }

  // ------------------------------------------------------------------ shell
  const TABS = [
    ["home", "🏠", "Home"],
    ["tasks", "✅", "Tasks"],
    ["wallet", "👛", "Wallet"],
    ["team", "👥", "Team"],
    ["admin", "🛠", "Admin"],
  ];
  const visibleTabs = () => TABS.filter(([id]) => id !== "admin" || (S.profile && (S.profile.isAdmin || S.profile.isEmployee)));

  function shellHtml(mainHtml) {
    const p = S.profile || {};
    const menu = S.menuOpen
      ? '<div class="menu" role="menu">' +
        visibleTabs().map(([id, ico, label]) =>
          '<button data-action="go" data-tab="' + id + '">' + ico + " " + label + "</button>").join("") +
        '<div class="sep"></div>' +
        '<button data-action="menu-upgrade">★ Upgrade' +
          (p.upgradeStatus ? '<span class="tick">✓</span>' : "") + "</button>" +
        '<button data-action="refresh">↻ Refresh</button>' +
        '<button data-action="toggle-theme">' + (isDark() ? "☀ Light mode" : "🌙 Dark mode") + "</button>" +
        '<div class="sep"></div>' +
        '<button data-action="logout">Log out</button></div>'
      : "";
    const nav = visibleTabs().map(([id, ico, label]) =>
      '<button data-action="go" data-tab="' + id + '" class="' + (S.tab === id ? "active" : "") + '">' +
      '<span class="ico">' + ico + "</span>" + label + "</button>").join("");
    return (
      '<header class="header"><h1>Go Earn Vehari</h1>' +
        '<div class="menu-wrap"><button class="icon-btn" data-action="toggle-menu" aria-label="Menu">⋯</button>' +
        menu + "</div></header>" +
      '<main class="main">' + mainHtml + "</main>" +
      '<nav class="bottom-nav">' + nav + "</nav>"
    );
  }

  function sheetHtml() {
    if (!S.sheet) return "";
    let inner = "";
    if (S.sheet.type === "proof") {
      const task = S.tasks.find((t) => t.id === S.sheet.taskId);
      if (!task) return "";
      inner = proofSheetHtml(task);
    } else if (S.sheet.type === "deposit") inner = depositSheetHtml();
    else if (S.sheet.type === "withdraw") inner = withdrawSheetHtml();
    else if (S.sheet.type === "withdraw-success") inner = withdrawSuccessSheetHtml();
    else if (S.sheet.type === "upgrade-first") inner = upgradeFirstSheetHtml();
    else if (S.sheet.type === "edit-job") inner = editJobSheetHtml();
    else if (S.sheet.type === "confirm") inner = confirmSheetHtml();
    return '<div class="overlay" data-action="overlay"><div class="sheet">' + inner + "</div></div>";
  }

  function render() {
    if (S.loading) {
      $app.innerHTML = '<div class="boot">Loading Go Earn Vehari…</div>';
      return;
    }
    if (!S.user) {
      $app.innerHTML = authView();
      return;
    }
    const views = { home: homeView, tasks: tasksView, wallet: walletView, team: teamView, admin: adminView };
    const mainHtml = S.page ? pageView() : (views[S.tab] || homeView)();
    $app.innerHTML = shellHtml(mainHtml) + sheetHtml();
    scheduleAdsense();
  }

  // ----------------------------------------------------------------- events
  document.addEventListener("keydown", (ev) => {
    if ((ev.key === "Enter" || ev.key === " ") && ev.target.classList &&
        ev.target.classList.contains("task-card")) {
      ev.preventDefault();
      ev.target.click();
    }
  });
  document.addEventListener("click", async (ev) => {
    const el = ev.target.closest("[data-action]");
    // Close menu on outside click.
    if (S.menuOpen && !ev.target.closest(".menu-wrap")) {
      S.menuOpen = false;
      if (!el) return render();
    }
    if (!el) return;
    const action = el.dataset.action;

    if (action === "overlay" && ev.target === el) { S.sheet = null; return render(); }
    if (action === "toggle-menu") { S.menuOpen = !S.menuOpen; return render(); }
    if (action === "go") { S.tab = el.dataset.tab; S.page = null; S.menuOpen = false; return render(); }
    if (action === "auth-mode") { S.authMode = el.dataset.mode; S.error = ""; S.notice = ""; return render(); }
    if (action === "toggle-theme") {
      const next = isDark() ? "light" : "dark";
      localStorage.setItem("gev-theme", next);
      applyTheme(); S.menuOpen = false; return render();
    }
    if (action === "logout") {
      S.menuOpen = false; S.page = null; S.draft = null;
      clearAutoLogout();
      await auth.signOut();
      return;
    }
    if (action === "refresh") {
      S.menuOpen = false; render();
      await loadAll(); render(); toast("Refresh ho gaya.");
      return;
    }
    if (action === "chip") {
      const { kind, value } = el.dataset;
      if (kind === "category") S.categoryFilter = value;
      if (kind === "store") S.storeCategory = value;
      if (kind === "submission") S.submissionFilter = value;
      if (kind === "team") S.teamFilter = value;
      if (kind === "job-status") S.jobStatusFilter = value;
      if (kind === "job-category") S.jobCategoryFilter = value;
      if (kind === "poster-review") S.posterReviewFilter = value;
      if (kind === "staff-submission") S.staffSubFilter = value;
      if (kind === "staff-deposit") S.staffDepFilter = value;
      if (kind === "staff-withdrawal") S.staffWdFilter = value;
      if (kind === "all-subs") S.allSubsFilter = value;
      if (kind === "users") S.usersFilter = value;
      return render();
    }
    if (action === "open-task") {
      const task = S.tasks.find((t) => t.id === el.dataset.id);
      if (!task) return;
      const maxPos = Number(task.maxPos) || 1;
      if (positionsTaken(task.id) >= maxPos) {
        toast("Is task par tumhari positions puri ho chuki hain (" + maxPos + ").");
        return;
      }
      S.sheet = { type: "proof", taskId: el.dataset.id };
      return render();
    }
    if (action === "open-sheet") {
      if (el.dataset.sheet === "withdraw")
        S.wdDraft = { method: "Easypaisa", account: "", amount: "" };
      S.sheet = { type: el.dataset.sheet };
      return render();
    }
    if (action === "close-sheet") { S.sheet = null; return render(); }
    if (action === "submit-proof") return submitProof(el.dataset.id);
    if (action === "submit-deposit") return submitDeposit();
    if (action === "submit-withdraw") {
      const p = S.profile || {};
      if (!p.upgradeStatus && !p.isAdmin) { S.sheet = { type: "upgrade-first" }; return render(); }
      return submitWithdraw();
    }
    if (action === "upgrade" || action === "menu-upgrade") {
      S.menuOpen = false;
      if (S.profile && S.profile.upgradeStatus) {
        S.tab = "wallet"; S.page = null; S.sheet = null; return render();
      }
      S.sheet = null;
      return doUpgrade();
    }
    if (action === "copy-code" || action === "copy-link" || action === "share-link") {
      const p = S.profile || {};
      const link = location.origin + "/?ref=" + encodeURIComponent(p.referralCode || "");
      const text = action === "copy-code" ? (p.referralCode || "") : link;
      if (action === "share-link" && navigator.share) {
        try { await navigator.share({ title: "Go Earn Vehari", text: "Mere referral link se join karo:", url: link }); }
        catch (err) { /* user cancelled */ }
        return;
      }
      try {
        await navigator.clipboard.writeText(text);
        toast(action === "copy-code" ? "Referral code copy ho gaya." : "Referral link copy ho gaya.");
      } catch (err) {
        toast("Copy nahi ho saka — manually copy karo.");
      }
      return;
    }
    // ---- Phase 3 actions ----
    if (action === "copy-text") return copyText(el.dataset.text, el.dataset.msg);
    if (action === "gateway-choice") {
      if (!el.disabled && S.gatewayChoice !== el.dataset.gateway) {
        S.gatewayChoice = el.dataset.gateway; S.gatewayMessage = "";
        S.autoDepDraft.amount = ""; // PKR aur $ amount mix na ho
      }
      return render();
    }
    if (action === "gateway-pay") return gatewayPay();
    if (action === "gateway-check") return gatewayCheck(el.dataset.id);
    if (action === "usdt-verify-deposit") return usdtVerifyDeposit();
    // ---- Phase 2 actions ----
    if (action === "page-back") { S.page = null; return render(); }
    if (action === "open-store") { S.page = { name: "store" }; S.menuOpen = false; return render(); }
    if (action === "open-post") {
      const kind = el.dataset.kind === "admin" ? "admin" : "poster";
      return openPostForm(kind === "admin" ? "post-admin" : "post-poster", kind);
    }
    if (action === "open-my-jobs") return openMyJobs(el.dataset.kind === "admin" ? "admin" : "poster");
    if (action === "open-templates") return openTemplates(el.dataset.context || "poster");
    if (action === "open-poster-review") {
      S.posterReviewFilter = "pending"; S.page = { name: "poster-review" }; return render();
    }
    if (action === "admin-section") {
      const sec = el.dataset.section;
      S.adminSection = sec; S.page = null;
      if (sec === "post") { S.draft = blankDraft("post-admin", "admin"); }
      if (sec === "jobs") { S.jobsKind = "admin"; resetJobFilters(); }
      if (sec === "templates") { S.templatesContext = "admin"; S.templateSearch = ""; S.templateSort = "updated"; }
      return render();
    }
    if (action === "add-step") {
      if (S.draft && S.draft.taskSteps.length < 10) S.draft.taskSteps.push("");
      return render();
    }
    if (action === "remove-step") {
      if (S.draft) S.draft.taskSteps.splice(Number(el.dataset.index), 1);
      return render();
    }
    if (action === "add-proof") {
      if (S.draft) S.draft.proofs.push({ label: "Proof " + (S.draft.proofs.length + 1), type: "screenshot" });
      return render();
    }
    if (action === "remove-proof") {
      if (S.draft && S.draft.proofs.length > 1) S.draft.proofs.splice(Number(el.dataset.index), 1);
      return render();
    }
    if (action === "form-cancel") {
      S.draft = null;
      if (S.page) S.page = null; else S.adminSection = "review";
      return render();
    }
    if (action === "submit-post-form") return submitPostForm();
    if (action === "edit-job") { S.sheet = { type: "edit-job", id: el.dataset.id }; return render(); }
    if (action === "save-edit-job") {
      const title = ((document.getElementById("edit-job-title") || {}).value || "").trim();
      const description = ((document.getElementById("edit-job-desc") || {}).value || "").trim();
      if (!title) return toast("Title likho.");
      if (S.busy) return;
      S.busy = true; render();
      try {
        await db.collection("tasks").doc(el.dataset.id).update({ title, description, updatedAt: TS() });
        S.sheet = null; toast("Job update ho gayi.");
        await loadAll();
      } catch (err) { toast((err && err.message) || "Job update nahi ho saki."); }
      finally { S.busy = false; render(); }
      return;
    }
    if (action === "close-job" || action === "delete-job") {
      const task = taskById(el.dataset.id) || {};
      const isDelete = action === "delete-job";
      const refund = el.dataset.kind === "poster"
        ? round2((Number(task.escrowHeld) || 0) + (Number(task.commissionHold) || 0)) : 0;
      S.sheet = {
        type: "confirm",
        title: isDelete ? "Delete job?" : "Close job early?",
        message: '"' + (task.title || "Task") + '" ' +
          (isDelete ? "delete ho jayegi." : "band ho jayegi.") +
          " Pending submissions reject ho jayengi aur workers ko notification jayegi." +
          (refund > 0 ? " Bacha hua escrow " + money(refund) + " tumhein refund ho jayega (platform fee wapas nahi)." : ""),
        confirmLabel: isDelete ? "Delete" : "Close early",
        confirmAction: isDelete ? "delete" : "close", id: el.dataset.id,
      };
      return render();
    }
    if (action === "repost-job") {
      const task = taskById(el.dataset.id);
      if (!task) return;
      const kind = el.dataset.kind === "admin" ? "admin" : "poster";
      return openPostForm(kind === "admin" ? "repost-admin" : "repost-poster", kind, task);
    }
    if (action === "save-template") {
      const task = taskById(el.dataset.id);
      if (!task || S.busy) return;
      S.busy = true; render();
      try { await saveTemplateFromJob(task, el.dataset.kind === "admin" ? "admin" : "poster"); }
      catch (err) { toast((err && err.message) || "Template save nahi ho saka."); }
      finally { S.busy = false; render(); }
      return;
    }
    if (action === "poster-decide") return posterDecide(el.dataset.id, el.dataset.decision);
    if (action === "staff-decide") return staffDecide(el.dataset.kind, el.dataset.id, el.dataset.decision);
    if (action === "new-template") {
      const kind = S.templatesContext === "admin" && isAdminUser() ? "admin" : "poster";
      return openPostForm(kind === "admin" ? "template-create-admin" : "template-create-poster", kind);
    }
    if (action === "use-template" || action === "edit-template") {
      const tpl = S.templates.find((t) => t.id === el.dataset.id);
      if (!tpl) return;
      const kind = tpl.kind === "admin" ? "admin" : "poster";
      if (action === "use-template") {
        if (kind === "admin" && !isAdminUser()) return toast("Admin template sirf admin use kar sakta hai.");
        if (kind === "admin") S.tab = "admin";
        return openPostForm("use-template", kind, tpl);
      }
      return openPostForm("template-edit", kind, tpl, tpl.id);
    }
    if (action === "delete-template") {
      const tpl = S.templates.find((t) => t.id === el.dataset.id) || {};
      S.sheet = {
        type: "confirm", title: "Delete template?",
        message: '"' + (tpl.title || "Template") + '" delete ho jayega.',
        confirmLabel: "Delete", confirmAction: "delete-template", id: el.dataset.id,
      };
      return render();
    }
    if (action === "confirm-yes") {
      const sheet = S.sheet;
      S.sheet = null;
      if (sheet.confirmAction === "close") return closeOrDeleteJob(sheet.id, false);
      if (sheet.confirmAction === "delete") return closeOrDeleteJob(sheet.id, true);
      if (sheet.confirmAction === "delete-template") {
        if (S.busy) return;
        S.busy = true; render();
        try {
          await db.collection("job_templates").doc(sheet.id).delete();
          toast("Template delete ho gaya.");
          await loadAll();
        } catch (err) { toast((err && err.message) || "Template delete nahi ho saka."); }
        finally { S.busy = false; render(); }
        return;
      }
      return render();
    }
    if (action === "adjust-balance") return adjustBalance(el.dataset.id);
    if (action === "toggle-employee") return toggleEmployee(el.dataset.id);
    if (action === "save-settings") return saveSettings();
    if (action === "send-announcement") return sendAnnouncement();
    if (action === "notif" && el.dataset.own === "1") {
      const n = S.notifications.find((x) => x.id === el.dataset.id);
      if (n && !n.read) {
        n.read = true; render();
        safeGet(db.collection("notifications").doc(n.id).update({ read: true, updatedAt: TS() }), null);
      }
      return;
    }
  });

  document.addEventListener("submit", (ev) => {
    if (ev.target.id === "auth-form") handleAuthSubmit(ev);
  });

  // Search boxes + form draft: update state/list only so inputs keep focus.
  document.addEventListener("input", (ev) => {
    const el = ev.target;
    if (el.id === "auto-amount") {
      S.autoDepDraft.amount = el.value;
      const preview = document.getElementById("easypaisa-preview");
      if (preview) preview.textContent = easypaisaPreviewText(el.value);
      return;
    }
    if (el.id === "auto-phone") { S.autoDepDraft.phone = el.value; return; }
    if (el.id === "usdt-txid") { S.usdtDepDraft.txid = el.value; return; }
    if (el.id === "usdt-amount") { S.usdtDepDraft.amount = el.value; return; }
    if (el.id === "wd-account") { S.wdDraft.account = el.value; return; }
    if (el.id === "wd-amount") { S.wdDraft.amount = el.value; return; }
    if (el.id === "team-search") {
      S.teamSearch = el.value;
      const list = document.getElementById("team-list");
      if (list) list.innerHTML = teamListHtml();
      return;
    }
    if (el.id === "job-search") {
      S.jobSearch = el.value;
      const list = document.getElementById("jobs-list");
      if (list) list.innerHTML = jobsListHtml(S.jobsKind);
      return;
    }
    if (el.id === "template-search") {
      S.templateSearch = el.value;
      const list = document.getElementById("templates-list");
      if (list) list.innerHTML = templatesListHtml();
      return;
    }
    if (el.id === "users-search") {
      S.usersSearch = el.value;
      const list = document.getElementById("users-list");
      if (list) list.innerHTML = usersListHtml();
      return;
    }
    if (!S.draft) return;
    if (el.dataset && el.dataset.draft) {
      S.draft[el.dataset.draft] = el.value;
      if (el.dataset.draft === "workerCount" && S.draft.kind === "poster") {
        const workers = Number(el.value) || 0;
        const total = document.getElementById("hold-total");
        const breakdown = document.getElementById("hold-breakdown");
        if (total) total.textContent = money(posterHold(workers));
        if (breakdown) breakdown.textContent = workers + " workers × $0.10 + $1 platform fee + " +
          workers + " × $0.01 commission";
      }
      return;
    }
    if (el.dataset && el.dataset.draftStep != null) {
      S.draft.taskSteps[Number(el.dataset.draftStep)] = el.value;
      return;
    }
    if (el.dataset && el.dataset.draftProofLabel != null) {
      const proof = S.draft.proofs[Number(el.dataset.draftProofLabel)];
      if (proof) proof.label = el.value;
    }
  });

  // Screenshot preview in proof sheet.
  document.addEventListener("change", (ev) => {
    const el = ev.target;
    if (el.id === "wd-method") { S.wdDraft.method = el.value; return render(); }
    if (el.id === "job-sort") { S.jobSort = el.value; return render(); }
    if (el.id === "template-sort") { S.templateSort = el.value; return render(); }
    if (S.draft && el.dataset) {
      if (el.dataset.draft) { S.draft[el.dataset.draft] = el.value; return; }
      if (el.dataset.draftProofType != null) {
        const proof = S.draft.proofs[Number(el.dataset.draftProofType)];
        if (proof) proof.type = el.value;
        return;
      }
      if (el.dataset.draftCheck) { S.draft[el.dataset.draftCheck] = !!el.checked; return; }
    }
    const m = /^proof-file-(\d+)$/.exec(ev.target.id || "");
    if (!m) return;
    const file = ev.target.files && ev.target.files[0];
    const slot = document.getElementById("proof-preview-" + m[1]);
    if (slot && file) {
      slot.innerHTML = '<img class="thumb" alt="Selected screenshot" src="' + URL.createObjectURL(file) + '" />';
    }
  });

  // ------------------------------------------------------------------- boot
  auth.onAuthStateChanged(async (user) => {
    S.user = user;
    if (user) {
      try {
        await ensureProfile(user, "", "");
        await loadAll();
      } catch (err) {
        console.warn(err);
      }
    } else {
      S.profile = null;
      S.tab = "home";
      S.page = null;
      S.draft = null;
      clearAutoLogout();
      fcmRegisteredUid = null;
      S.gatewayPending = null;
      S.gatewayMessage = "";
      if (refFromUrl()) S.authMode = "signup";
    }
    S.loading = false;
    render();
  });

  loadServerConfig(); // /api/config on load; loadAll refreshes it too
  render();
})();
