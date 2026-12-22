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

  // Account switcher: every saved account gets its OWN named Firebase app
  // instance, so each account keeps its own Auth session on this device
  // (Firebase persists sessions per app name). Passwords are never stored.
  // `app`/`auth`/`db` always point at the ACTIVE account's instance.
  let app = firebase.initializeApp(window.FIREBASE_CONFIG);
  let auth = app.auth();
  let db = app.firestore();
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
    usdtDepDraft: { txid: "", amount: "", sender: "", mode: "sender" }, // mode: sender | txid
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
    authBusy: false,     // auth form only — never blocked by other busy work
    lastName: "",
    menuOpen: false,
    sheet: null,         // { type: 'proof'|'deposit'|'withdraw'|'upgrade-first', taskId? }
    posterProfiles: {},  // taskId -> { loading, data, error } (poster info box)
    categoryFilter: "all",
    storeCategory: "all",
    storeTab: "products", // products|shops|mine
    storeSearch: "",
    myStoreFilter: "all",
    store: { loaded: false, error: "", products: [], shops: [], orders: [], claims: [] },
    adminStoreTab: "products", // products|shops|orders|claims
    adminOrderFilter: "pending",
    adminClaimFilter: "pending",
    adminStore: { loaded: false, error: "", products: [], shops: [], orders: [], claims: [] },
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
    adminSection: "review", // review|post|jobs|templates|proofs|referral-list|users|settings|announcement
    employeeSection: "review", // review|templates|referral-list (employee: review queues + admin templates read-only + referral list view)
    referralList: { loaded: false, error: "", items: [] },
    taskPrefs: { loaded: false, hiddenTaskIds: [], blockedPosterUids: [], followedPosterUids: [] },
    adminReports: { loaded: false, error: "", items: [] },
    internetReward: { loaded: false, loading: false, error: "", data: null },
    internetRewardNumber: "",
    adminInternetClaims: { loaded: false, error: "", items: [] },
    myProfile: { loaded: false, loading: false, error: "", data: null },
    adminTemplates: { loaded: false, error: "", list: [] },
    staff: { submissions: [], deposits: [], withdraws: [], users: [] },
    staffLoaded: false,
    staffToastShown: false,
    staffSubFilter: "pending",
    staffDepFilter: "pending",
    staffWdFilter: "pending",
    allSubsFilter: "all",
    usersFilter: "all",
    usersSearch: "",
    addingAccount: false, // Add account / re-login form over current session
    reauthEmail: "",      // set when a saved session expired: password prompt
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
  // SproutGigs-style submission status labels (Finished Tasks filter):
  // Satisfied = approved, Not Satisfied = rejected,
  // Pending Rating = pending, Needs Revise = revise.
  // submission-status:start
  const SUBMISSION_STATUS_LABELS = {
    approved: "Satisfied",
    rejected: "Not Satisfied",
    pending: "Pending Rating",
    revise: "Needs Revise",
  };
  const submissionStatusLabel = (status) =>
    SUBMISSION_STATUS_LABELS[String(status || "pending").toLowerCase()] ||
    String(status || "pending");
  const isOutstandingStatus = (status) =>
    ["pending", "revise"].includes(String(status || "").toLowerCase());
  // submission-status:end
  const submissionPill = (status) => {
    const st = String(status || "pending").toLowerCase();
    return '<span class="pill ' + esc(st) + '">' +
      esc(submissionStatusLabel(st)) + "</span>";
  };
  const reviseReasonHtml = (s) => {
    const st = String((s && s.status) || "").toLowerCase();
    if (st === "revise" && s.reviseReason)
      return '<div class="revise-box"><strong>Needs Revise:</strong> ' +
        esc(s.reviseReason) + "</div>";
    if (st === "pending" && s.previousReviseReason)
      return '<div class="revise-box muted">Previous revise request: ' +
        esc(s.previousReviseReason) + "</div>";
    return "";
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

  // ------------------------------------------------------ account switcher
  // Saved accounts live only on this device: slot + uid + name + email.
  // The actual login session is kept by Firebase Auth itself (per named
  // app instance), so switching needs no password while the session is
  // valid. No password or token is ever written to localStorage by us.
  const ACCOUNTS_KEY = "gev-accounts";
  const ACTIVE_ACCOUNT_KEY = "gev-active-account";
  const PENDING_GOOGLE_SLOT_KEY = "gev-pending-google-slot";
  const instances = { main: { slot: "main", app, auth, db } };
  let activeSlot = "main";
  let sessionGen = 0;      // bumped on every switch/logout; stale loads bail
  let authUnsub = null;
  let pendingAdd = null;   // { slot, prevSlot, prevUser, reauth }
  let suppressAuthUid = null;
  const stillMe = (uid) => !!(S.user && S.user.uid === uid);

  function loadSavedAccounts() {
    try {
      const a = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) || "[]");
      return Array.isArray(a) ? a.filter((x) => x && x.slot && x.uid) : [];
    } catch (e) { return []; }
  }
  let savedAccounts = loadSavedAccounts();
  function saveAccounts() {
    try {
      localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(savedAccounts));
      localStorage.setItem(ACTIVE_ACCOUNT_KEY, activeSlot);
    } catch (e) { /* private mode etc. — switcher just won't persist */ }
  }
  function instanceFor(slot) {
    if (instances[slot]) return instances[slot];
    let a;
    try { a = firebase.app(slot); }
    catch (e) { a = firebase.initializeApp(window.FIREBASE_CONFIG, slot); }
    const inst = { slot, app: a, auth: a.auth(), db: a.firestore() };
    instances[slot] = inst;
    return inst;
  }
  function setActiveInstance(slot) {
    const inst = instanceFor(slot);
    activeSlot = slot;
    app = inst.app; auth = inst.auth; db = inst.db;
    return inst;
  }
  function registerAccount(slot, user, name) {
    if (!user || !user.uid) return;
    const email = user.email || "";
    const nm = name || user.displayName || (email ? email.split("@")[0] : "Account");
    const ex = savedAccounts.find((x) => x.uid === user.uid);
    if (ex) { ex.slot = slot; ex.email = email; if (nm) ex.name = nm; }
    else savedAccounts.push({ slot, uid: user.uid, email, name: nm });
    saveAccounts();
  }
  // Clear every per-account in-memory field so balances, notifications and
  // role data can never leak from one account into the next.
  function resetAccountState() {
    sessionGen++;
    S.profile = null;
    S.tasks = []; S.mySubmissions = []; S.deposits = []; S.withdraws = [];
    S.upgrades = []; S.referrals = []; S.notifications = [];
    S.posterProfiles = {}; S.templates = []; S.posterSubmissions = [];
    S.store = { loaded: false, error: "", products: [], shops: [], orders: [], claims: [] };
    S.adminStore = { loaded: false, error: "", products: [], shops: [], orders: [], claims: [] };
    S.referralList = { loaded: false, error: "", items: [] };
    S.taskPrefs = { loaded: false, hiddenTaskIds: [], blockedPosterUids: [], followedPosterUids: [] };
    S.adminReports = { loaded: false, error: "", items: [] };
    S.internetReward = { loaded: false, loading: false, error: "", data: null };
    S.internetRewardNumber = "";
    S.adminInternetClaims = { loaded: false, error: "", items: [] };
    S.myProfile = { loaded: false, loading: false, error: "", data: null };
    S.adminTemplates = { loaded: false, error: "", list: [] };
    S.staff = { submissions: [], deposits: [], withdraws: [], users: [] };
    S.staffLoaded = false; S.staffToastShown = false;
    S.gatewayPending = null; S.gatewayMessage = "";
    S.autoDepDraft = { amount: "", phone: "" };
    S.usdtDepDraft = { txid: "", amount: "", sender: "", mode: "sender" };
    S.wdDraft = { method: "Easypaisa", account: "", amount: "" };
    S.tab = "home"; S.page = null; S.sheet = null; S.draft = null;
    S.menuOpen = false; S.error = ""; S.notice = "";
    S.adminSection = "review"; S.employeeSection = "review";
    fcmRegisteredUid = null;
    clearAutoLogout();
  }
  function attachAuthListener() {
    if (authUnsub) { authUnsub(); authUnsub = null; }
    const myAuth = auth;
    authUnsub = myAuth.onAuthStateChanged((user) => {
      if (myAuth !== auth) return; // stale instance after a switch
      handleAuthState(user);
    });
  }
  async function handleAuthState(user) {
    const gen = sessionGen;
    if (user && suppressAuthUid === user.uid) {
      suppressAuthUid = null;
      S.user = user;
      return; // finalizeAuth() is already loading this account
    }
    S.user = user;
    if (user) {
      registerAccount(activeSlot, user, "");
      try {
        const ref = pendingGoogleRef();
        const profile = await ensureProfile(user, user.displayName || "", ref);
        if (gen !== sessionGen || !stillMe(user.uid)) return;
        if (profile) registerAccount(activeSlot, user, profile.name);
        if (profile && profile.__created && ref) await recordReferral(ref);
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
    if (gen !== sessionGen) return;
    S.loading = false;
    render();
  }
  function waitForAuthUser(inst) {
    return new Promise((resolve) => {
      let done = false;
      const un = inst.auth.onAuthStateChanged((u) => {
        if (done) return;
        done = true; un(); resolve(u);
      });
      setTimeout(() => {
        if (done) return;
        done = true; un(); resolve(inst.auth.currentUser || null);
      }, 6000);
    });
  }
  async function validSessionUser(slot, uid) {
    const user = await waitForAuthUser(instanceFor(slot));
    if (!user || user.uid !== uid) return null;
    try {
      await Promise.race([
        user.getIdToken(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000)),
      ]);
    } catch (e) { return null; }
    return user;
  }
  function activateSlot(slot, user) {
    resetAccountState();
    setActiveInstance(slot);
    S.user = user;
    S.addingAccount = false;
    S.reauthEmail = "";
    pendingAdd = null;
    S.loading = true;
    saveAccounts();
    attachAuthListener();
    render();
  }
  function startAddAccount() {
    pendingAdd = {
      slot: "acct-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      prevSlot: activeSlot, prevUser: S.user, reauth: false,
    };
    S.addingAccount = true;
    S.reauthEmail = "";
    S.authMode = "login";
    S.authBusy = false; S.busy = false;
    S.lastEmail = ""; S.lastName = "";
    S.error = ""; S.notice = ""; S.menuOpen = false;
    render();
  }
  function startReauth(saved) {
    pendingAdd = { slot: saved.slot, prevSlot: activeSlot, prevUser: S.user, reauth: true };
    S.addingAccount = true;
    S.reauthEmail = saved.email || "";
    S.authBusy = false; S.busy = false;
    S.authMode = "login";
    S.lastEmail = saved.email || "";
    S.error = ""; S.notice = ""; S.menuOpen = false;
    render();
  }
  function cancelAddAccount() {
    const prev = pendingAdd;
    pendingAdd = null;
    S.addingAccount = false;
    S.reauthEmail = "";
    S.authBusy = false;
    S.error = ""; S.notice = "";
    if (prev && !prev.prevUser) {
      // Came from the login page / after logout: back to plain login.
      S.user = null;
      setActiveInstance("main");
      saveAccounts();
      attachAuthListener();
    }
    render();
  }
  async function switchToAccount(slot) {
    const saved = savedAccounts.find((x) => x.slot === slot);
    if (!saved) return;
    if (S.user && saved.uid === S.user.uid && slot === activeSlot) {
      S.menuOpen = false; S.addingAccount = false;
      return render();
    }
    S.menuOpen = false;
    S.busy = true; render();
    let user = null;
    try { user = await validSessionUser(slot, saved.uid); }
    catch (e) { user = null; }
    finally { S.busy = false; }
    if (user) {
      activateSlot(slot, user);
      toast("Switched to " + (saved.name || saved.email));
    } else {
      // Session expired/revoked: ask for this account's password only.
      startReauth(saved);
      S.notice = "Session expired — enter the password for " + saved.email + " to switch.";
      render();
    }
  }
  // Point the globals at the pending account's instance for a sign-in
  // attempt (profile creation must run under that account's auth).
  function beginAuthAttempt() {
    if (!S.addingAccount || !pendingAdd) return;
    if (authUnsub) { authUnsub(); authUnsub = null; }
    const inst = instanceFor(pendingAdd.slot);
    app = inst.app; auth = inst.auth; db = inst.db;
  }
  function failAuthAttempt() {
    if (!S.addingAccount || !pendingAdd) return;
    setActiveInstance(pendingAdd.prevSlot);
    attachAuthListener();
  }
  async function finalizeAuth(user, name, ref) {
    const slot = S.addingAccount && pendingAdd ? pendingAdd.slot : activeSlot;
    try { sessionStorage.removeItem(PENDING_GOOGLE_SLOT_KEY); } catch (e) { /* ignore */ }
    resetAccountState();
    setActiveInstance(slot);
    S.user = user;
    S.addingAccount = false;
    S.reauthEmail = "";
    pendingAdd = null;
    S.loading = true;
    registerAccount(slot, user, name);
    const profile = await ensureProfile(user, name, ref);
    if (profile) registerAccount(slot, user, profile.name);
    if (profile && profile.__created && ref) await recordReferral(ref);
    saveAccounts();
    suppressAuthUid = user.uid;
    attachAuthListener();
    await loadAll();
    S.loading = false;
  }
  async function handleLogout() {
    S.menuOpen = false; S.page = null; S.draft = null;
    clearAutoLogout();
    const uid = S.user && S.user.uid;
    if (authUnsub) { authUnsub(); authUnsub = null; }
    try { await auth.signOut(); } catch (err) { console.warn(err); }
    // Only the current account is logged out and removed from the switcher.
    savedAccounts = savedAccounts.filter((x) => x.uid !== uid);
    resetAccountState();
    S.user = null;
    const next = savedAccounts[0];
    if (next) {
      const user = await validSessionUser(next.slot, next.uid);
      if (user) {
        activateSlot(next.slot, user);
        toast("Logged out — switched to " + (next.name || next.email));
        return;
      }
      setActiveInstance(next.slot);
      saveAccounts();
      S.loading = false;
      startReauth(next);
      S.notice = "Logged out. Enter the password for " + next.email + " to continue.";
      render();
      return;
    }
    setActiveInstance("main");
    saveAccounts();
    S.loading = false;
    attachAuthListener();
    render();
  }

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
    mySubsForTask(taskId).filter((s) => ["pending", "revise", "approved"].includes(String(s.status).toLowerCase())).length;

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
    const gen = sessionGen;
    const stale = () => gen !== sessionGen || !stillMe(uid);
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
    if (stale()) return;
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
        usdtNetwork: "bep20", // sirf BEP20 — TRC20 band hai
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
    if (stale()) return;
    await loadPosterSubmissions();
    if (stale()) return;
    if (S.profile && (S.profile.isAdmin || S.profile.isEmployee)) {
      await loadStaffData();
      if (!S.profile.isAdmin) await loadAdminTemplates();
    } else {
      S.staff = { submissions: [], deposits: [], withdraws: [], users: [] };
      S.staffLoaded = false;
    }
    if (stale()) return;
    await loadStore();
    if (stale()) return;
    await loadTaskPrefs();
    if (stale()) return;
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

  // Google sign-in: referral code entered before tapping "Continue with
  // Google" (or from a ?ref= link) survives the popup/redirect round-trip
  // in sessionStorage and is applied only when the profile is first created.
  const GOOGLE_REF_KEY = "goearn-google-ref";
  const pendingGoogleRef = () => {
    try { return sessionStorage.getItem(GOOGLE_REF_KEY) || ""; } catch (e) { return ""; }
  };
  const clearGoogleRef = () => {
    try { sessionStorage.removeItem(GOOGLE_REF_KEY); } catch (e) { /* ignore */ }
  };

  let ensureProfileInFlight = null; // { uid, promise } — auth-state + popup handler race guard
  function ensureProfile(user, name, referredByCode) {
    if (ensureProfileInFlight && ensureProfileInFlight.uid === user.uid)
      return ensureProfileInFlight.promise;
    const promise = (async () => {
      let profile = await loadProfile(user.uid);
      if (!profile) {
        const doc = {
          name: name || user.displayName || (user.email || "").split("@")[0],
          email: user.email || "",
          referralCode: genReferralCode(),
          referredBy: referredByCode || pendingGoogleRef() || "",
          mainBalance: 0,
          upgradeStatus: false,
          isAdmin: false,
          isEmployee: false,
          fcmToken: "",
          createdAt: TS(),
        };
        await db.collection("users").doc(user.uid).set(doc);
        profile = { id: user.uid, ...doc, __created: true };
      }
      // Existing profile: never overwrite balance/upgrade/admin/employee/referral.
      clearGoogleRef();
      if (stillMe(user.uid)) S.profile = profile;
      return profile;
    })();
    ensureProfileInFlight = { uid: user.uid, promise };
    promise.catch(() => {}).finally(() => {
      if (ensureProfileInFlight && ensureProfileInFlight.promise === promise)
        ensureProfileInFlight = null;
    });
    return promise;
  }

  const recordedReferralKeys = new Set();
  async function recordReferral(code) {
    const key = (S.user ? S.user.uid : "") + ":" + code;
    if (recordedReferralKeys.has(key)) return null;
    recordedReferralKeys.add(key);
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
    if (S.authBusy) return;
    S.error = ""; S.notice = "";
    // Read every field BEFORE any render() — rendering rebuilds the form
    // and would wipe the typed name/password/referral code.
    const email = ((document.getElementById("auth-email") || {}).value || "").trim();
    const password = (document.getElementById("auth-password") || {}).value || "";
    const name = ((document.getElementById("auth-name") || {}).value || "").trim();
    const ref = ((document.getElementById("auth-ref") || {}).value || "").trim();
    S.lastEmail = email;
    S.lastName = name;
    if (!email) { S.error = "Enter your email."; return render(); }
    if (S.authMode === "signup" && !name) {
      S.error = "Enter your name."; return render();
    }
    if (S.authMode !== "forgot" && !password) {
      S.error = "Enter your password."; return render();
    }
    if (S.authMode === "signup" && password.length < 6) {
      S.error = "Keep your password at least 6 characters long.";
      return render();
    }
    S.authBusy = true; render();
    try {
      if (S.authMode === "forgot") {
        const targetAuth = S.addingAccount && pendingAdd
          ? instanceFor(pendingAdd.slot).auth : auth;
        await targetAuth.sendPasswordResetEmail(email);
        S.notice = "Password reset email sent — check your inbox.";
        S.authMode = "login";
      } else if (S.authMode === "signup") {
        beginAuthAttempt();
        const cred = await auth.createUserWithEmailAndPassword(email, password);
        await finalizeAuth(cred.user, name, ref);
        toast("Account created — welcome!");
      } else {
        beginAuthAttempt();
        const cred = await auth.signInWithEmailAndPassword(email, password);
        await finalizeAuth(cred.user, "", "");
      }
    } catch (err) {
      failAuthAttempt();
      S.error = friendlyAuthError(err);
    } finally {
      S.authBusy = false;
      render();
    }
  }

  async function handleGoogleSignIn() {
    if (S.authBusy) return;
    S.error = ""; S.notice = "";
    const ref = ((document.getElementById("auth-ref") || {}).value || "").trim() || refFromUrl();
    try {
      if (ref) sessionStorage.setItem(GOOGLE_REF_KEY, ref);
      else sessionStorage.removeItem(GOOGLE_REF_KEY);
    } catch (e) { /* ignore */ }
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    S.authBusy = true; render();
    try {
      beginAuthAttempt();
      const cred = await auth.signInWithPopup(provider);
      await finalizeAuth(cred.user, cred.user.displayName || "", ref);
      toast("Welcome to Go Earn Vehari!");
    } catch (err) {
      const code = (err && err.code) || "";
      // Popup blocked/closed (common on mobile): fall back to redirect.
      if (code.includes("popup-blocked") || code.includes("popup-closed") ||
          code.includes("cancelled-popup-request") ||
          code.includes("operation-not-supported-in-this-environment")) {
        try {
          // Remember WHICH account slot started the redirect so the
          // result is picked up on that same instance after returning.
          try {
            sessionStorage.setItem(PENDING_GOOGLE_SLOT_KEY,
              S.addingAccount && pendingAdd ? pendingAdd.slot : activeSlot);
          } catch (e) { /* ignore */ }
          await auth.signInWithRedirect(provider);
          return; // page navigates away; result handled on return
        } catch (redirectErr) {
          failAuthAttempt();
          S.error = friendlyAuthError(redirectErr);
        }
      } else {
        failAuthAttempt();
        S.error = friendlyAuthError(err);
      }
    } finally {
      S.authBusy = false;
      render();
    }
  }

  function friendlyAuthError(err) {
    const code = (err && err.code) || "";
    if (code.includes("email-already-in-use")) return "This email is already registered — please log in.";
    if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found"))
      return "Email or password is incorrect.";
    if (code.includes("weak-password")) return "Keep your password at least 6 characters long.";
    if (code.includes("invalid-email")) return "Enter a valid email.";
    if (code.includes("network")) return "Check your internet connection.";
    if (code.includes("account-exists-with-different-credential"))
      return "This email already has a password account — please log in with your password instead.";
    if (code.includes("popup-closed") || code.includes("cancelled-popup-request"))
      return "Google sign-in was closed — please try again.";
    if (code.includes("popup-blocked"))
      return "Your browser blocked the Google popup — please allow popups and try again.";
    if (code.includes("unauthorized-domain"))
      return "This domain is not authorized in Firebase — the domain will need to be authorized on deploy.";
    return (err && err.message) || "Something went wrong, please try again.";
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
        if (!userSnap.exists) throw new Error("Profile not found.");
        const me = userSnap.data();
        if (me.upgradeStatus === true || recordSnap.exists) {
          throw new Error("ALREADY_UPGRADED");
        }
        const balance = Number(me.mainBalance) || 0;
        if (balance < fee) {
          throw new Error("Low balance — you need " + money(fee) + " to upgrade, your balance is " + money(balance) + ".");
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
          toast("Account upgraded ★ — your referrer also got a " + money(bonus.amount || S.settings.referralBonus) + " bonus.");
        }
      } catch (err) {
        console.warn("upgrade-bonus-settle:", err && err.message);
      }
      await loadAll();
    } catch (err) {
      if (err && err.message === "ALREADY_UPGRADED") {
        toast("Account is already upgraded — no charge was made.");
        await loadAll();
      } else {
        toast((err && err.message) || "Could not upgrade.");
      }
    } finally {
      S.busy = false;
      // Profile Upgrade status card must re-read after an upgrade attempt.
      S.myProfile = { loaded: false, loading: false, error: "", data: null };
      render();
    }
  }

  // ------------------------------------------------------------------ views
  // Poster identity: poster uid, else employee uid (employee-posted
  // admin task), else admin uid — same person the poster box names.
  const posterIdentity = (t) =>
    (t && (t.postedBy || t.postedByEmployeeUid || t.createdByAdmin)) || "";
  const liveTasks = () => S.tasks.filter((t) => isLiveTask(t) &&
    !S.taskPrefs.hiddenTaskIds.includes(t.id) &&
    !S.taskPrefs.blockedPosterUids.includes(posterIdentity(t)));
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
    const reviseSub = mySubsForTask(t.id).find(
      (s) => String(s.status).toLowerCase() === "revise");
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
        (reviseSub ? "Needs Revise — tap to submit proof again ›"
          : maxed ? "Positions are full (" + maxPos + ")"
          : "Tap to submit proof ›") +
      "</div>" +
      "</article>";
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
      storeEntryCardHtml() +
      adsenseHtml() +
      '<section><div class="row spread"><h2 style="margin:0">Today\'s tasks</h2>' +
        '<button class="link" data-action="go" data-tab="tasks">See all</button></div>' +
        '<div class="list" style="margin-top:10px">' +
        (todays.length ? todays.map(taskCardHtml).join("") : '<div class="card empty">No live tasks yet.</div>') +
        "</div></section>" +
      '<section><h2 style="margin:0 0 10px">Notifications</h2><div class="list">' +
        (notifs || '<div class="card empty">No notifications.</div>') + "</div></section>"
    );
  }

  function tasksView() {
    const live = liveTasks();
    const shown = live.filter((t) => S.categoryFilter === "all" || taskCategory(t) === S.categoryFilter);
    const subCounts = { all: S.mySubmissions.length, pending: 0, approved: 0, rejected: 0, revise: 0 };
    S.mySubmissions.forEach((s) => {
      const k = String(s.status || "").toLowerCase();
      if (k in subCounts) subCounts[k]++;
    });
    const shownSubs = S.mySubmissions.filter(
      (s) => S.submissionFilter === "all" || String(s.status).toLowerCase() === S.submissionFilter
    );
    const subsHtml = shownSubs.map((s) => {
      const task = S.tasks.find((t) => t.id === s.taskId);
      const isRevise = String(s.status).toLowerCase() === "revise";
      return '<article class="card"><div class="row spread"><strong>' +
        esc(s.taskTitle || (task && task.title) || "Task") + "</strong>" + submissionPill(s.status) + "</div>" +
        '<div class="small muted">' + esc(fmtDate(s.createdAt)) +
        (s.reward != null ? " · " + money(s.reward) : "") + "</div>" +
        reviseReasonHtml(s) +
        (s.screenshotUrl ? '<img class="thumb" alt="Proof screenshot" src="' + esc(s.screenshotUrl) + '" />' : "") +
        (s.textProof ? '<p class="small" style="margin:8px 0 0">' + esc(s.textProof) + "</p>" : "") +
        (isRevise
          ? '<button class="btn block" style="margin-top:12px" data-action="open-revise" data-id="' +
            esc(s.id) + '" data-task="' + esc(s.taskId) + '"' +
            (S.busy ? " disabled" : "") + ">Submit proof again</button>"
          : "") +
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
        (shown.length ? shown.map(taskCardHtml).join("") : '<div class="card empty">No live tasks in this category.</div>') +
      "</section>" +
      '<section><h2 style="margin:0 0 10px">My submissions</h2>' +
        chipsHtml("submission", [
          ["all", "All Tasks", subCounts.all],
          ["approved", "Satisfied", subCounts.approved],
          ["rejected", "Not Satisfied", subCounts.rejected],
          ["pending", "Pending Rating", subCounts.pending],
          ["revise", "Needs Revise", subCounts.revise],
        ], S.submissionFilter) +
        '<div class="list" style="margin-top:10px">' +
        (subsHtml || '<div class="card empty">No submissions in this filter.</div>') +
        "</div></section>"
    );
  }

  // ------------------------------------------------------------ proof sheet
  // SproutGigs-style submit page: expected steps, required proofs,
  // then numbered proof inputs. Submission logic unchanged.
  function sgHead(text) {
    return '<h3 class="sg-head"><span class="q-badge" aria-hidden="true">?</span>' + esc(text) + "</h3>";
  }

  // Poster profile/info box on the submit page (SproutGigs-style):
  // Done, Poster, Time to rate, Category, Member since, Poster stats.
  // Name/member-since/stats come from /api/poster-profile (aggregate
  // only, no email); basic fields render immediately and the box
  // degrades gracefully if the server cannot answer.
  // poster-profile-format:start
  const memberSinceText = (ms, now) => {
    const t = Number(ms) || 0;
    if (!t) return "—";
    const days = Math.floor(((now || Date.now()) - t) / 86400000);
    if (days < 1) return "Today";
    if (days === 1) return "1 day ago";
    if (days < 30) return days + " days ago";
    const months = Math.floor(days / 30);
    if (months === 1) return "1 month ago";
    if (days < 365) return months + " months ago";
    const years = Math.floor(days / 365);
    return years === 1 ? "1 yr ago" : years + " yrs ago";
  };
  const posterStatsText = (poster) => {
    if (!poster || !Number(poster.reviewedCount)) return "New poster";
    const rate = poster.approvalRate == null ? "—" : Math.round(Number(poster.approvalRate)) + "%";
    return (Number(poster.approvedCount) || 0) + " / " + rate;
  };
  const timeToRateText = (task) => {
    const days = Math.floor(Number(task && task.autoApproveDays) || 0);
    if (!days) return "—";
    return days === 1 ? "1 day" : days + " days";
  };
  // poster-profile-format:end

  function posterProfileBoxHtml(task) {
    const entry = S.posterProfiles[task.id];
    if (!entry) loadPosterProfile(task.id);
    const poster = entry && entry.data;
    const loading = !entry || entry.loading;
    const total = workerCount(task);
    const done = Math.max(0, Math.floor(approvedCount(task)) || 0);
    const item = (label, value) =>
      '<div class="poster-item"><div class="poster-label">' + label + "</div>" +
      '<div class="poster-value">' + esc(value) + "</div></div>";
    return '<section class="poster-box" id="poster-profile-box" aria-label="Poster profile">' +
      item("Done", total > 0 ? done + " of " + total : String(done)) +
      item("Poster", poster ? poster.name : loading ? "…" : task.postedBy ? "Poster" : "Admin") +
      item("Time to rate", timeToRateText(task)) +
      item("Category", categoryLabel(taskCategory(task))) +
      item("Member since", poster ? memberSinceText(poster.memberSince) : loading ? "…" : "—") +
      item("Poster stats", poster ? posterStatsText(poster) : loading ? "…" : "New poster") +
      "</section>";
  }

  async function loadPosterProfile(taskId) {
    if (S.posterProfiles[taskId]) return;
    S.posterProfiles[taskId] = { loading: true, data: null, error: "" };
    try {
      const data = await apiGet("/api/poster-profile?taskId=" + encodeURIComponent(taskId));
      S.posterProfiles[taskId] = { loading: false, data: data.poster || null, error: "" };
    } catch (err) {
      S.posterProfiles[taskId] = { loading: false, data: null, error: (err && err.message) || "" };
    }
    // Update only the box node — a full render would clear any proof
    // file/text the worker already selected.
    const box = document.getElementById("poster-profile-box");
    const task = S.tasks.find((t) => t.id === taskId);
    if (box && task && S.sheet && S.sheet.type === "proof" && S.sheet.taskId === taskId) {
      box.outerHTML = posterProfileBoxHtml(task);
    }
  }
  function proofSheetHtml(task) {
    const reqs = proofRequirements(task);
    const fields = reqs.map((r, i) => {
      const head = '<p class="proof-item-head">' + (i + 1) + ". " + esc(r.label) +
        " — " + (r.type === "screenshot" ? "Screenshot" : "Text") +
        (r.required ? " *" : " (optional)") + "</p>";
      if (r.type === "screenshot") {
        return '<div class="proof-item">' + head +
          '<p class="hint">Upload a screenshot (max 2MB, it will be auto-compressed)</p>' +
          '<input type="file" id="proof-file-' + i + '" accept="image/*" /></div>';
      }
      return '<div class="proof-item">' + head +
        '<p class="hint">Type your proof here. Never send a password.</p>' +
        '<textarea id="proof-text-' + i + '" placeholder="Type your proof here"></textarea></div>';
    }).join("");
    const desc = String(task.description || "").trim();
    const steps = taskSteps(task).map((s) => String(s || "").trim()).filter(Boolean);
    const expected = [...(desc ? [desc] : []), ...steps];
    if (!expected.length) expected.push("Complete the task and submit your proof below.");
    const requiredList = reqs.map((r) =>
      esc(r.label) + " — " + (r.type === "screenshot"
        ? "upload a clear screenshot"
        : "type your text proof") +
      (r.required ? "" : " (optional)"));
    const reviseSub = S.sheet && S.sheet.submissionId
      ? S.mySubmissions.find((x) => x.id === S.sheet.submissionId) : null;
    return '<h2 class="sg-title">' + esc(task.title || "Task") + "</h2>" +
      '<p class="muted small">Reward: <strong>+' + money(task.reward) + "</strong></p>" +
      (reviseSub ? reviseReasonHtml(reviseSub) +
        '<p class="muted small">Fix your proof and submit it again — this same submission will be updated, a new one will not be created.</p>' : "") +
      posterProfileBoxHtml(task) +
      jobActionsHtml(task) +
      '<section class="sg-section">' + sgHead("What is expected from freelancers?") +
        '<ol class="sg-list">' + expected.map((s) => "<li>" + esc(s) + "</li>").join("") + "</ol></section>" +
      '<section class="sg-section">' + sgHead("Required proof that task was finished?") +
        '<ol class="sg-list">' + requiredList.map((s) => "<li>" + s + "</li>").join("") + "</ol></section>" +
      '<section class="sg-section">' + sgHead("Submit your proofs below") + fields + "</section>" +
      '<div class="row" style="margin-top:16px">' +
        '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
        '<button class="btn" data-action="submit-proof" data-id="' + esc(task.id) + '" style="flex:1;background:var(--green);color:#fff" ' +
        (S.busy ? "disabled" : "") + ">" +
        (S.sheet && S.sheet.submissionId ? "SUBMIT PROOF AGAIN" : "SUBMIT PROOFS") +
        "</button></div>";
  }


  // Report Job | Hide Job | Block Buyer | Follow Buyer (SproutGigs-style
  // row under the poster box). Preferences are per-user, server-side.
  function jobActionsHtml(task) {
    const identity = posterIdentity(task);
    const own = identity && S.user && identity === S.user.uid;
    const hidden = S.taskPrefs.hiddenTaskIds.includes(task.id);
    const blocked = identity && S.taskPrefs.blockedPosterUids.includes(identity);
    const following = identity && S.taskPrefs.followedPosterUids.includes(identity);
    const link = (action, label, cls) =>
      '<button type="button" class="job-action-link ' + (cls || "") +
      '" data-action="' + action + '" data-id="' + esc(task.id) + '">' + label + "</button>";
    return '<div class="job-actions-row">' +
      link("job-report-open", "Report Job", "danger-link") +
      '<span class="job-action-sep">|</span>' +
      link("job-hide", hidden ? "Unhide Job" : "Hide Job") +
      (own ? "" :
        '<span class="job-action-sep">|</span>' +
        link("job-block", blocked ? "Unblock Buyer" : "Block Buyer") +
        '<button type="button" class="btn small-btn follow-btn" data-action="job-follow" data-id="' +
        esc(task.id) + '">' + (following ? "Following ✓" : "Follow Buyer") + "</button>") +
      "</div>";
  }
  function jobReportSheetHtml() {
    const task = S.tasks.find((t) => t.id === (S.sheet && S.sheet.id));
    return "<h2>Report Job</h2>" +
      '<p class="muted small">"' + esc((task && task.title) || "Task") +
      '" — tell the admin what is wrong with this job. The poster will not see your name.</p>' +
      '<label class="field">Reason<textarea id="job-report-reason" maxlength="500" ' +
      'placeholder="Write the reason"></textarea></label>' +
      '<div class="row" style="margin-top:16px">' +
      '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn" data-action="job-report-send" data-id="' + esc(S.sheet.id) +
      '" style="flex:1" ' + (S.busy ? "disabled" : "") + ">SEND REPORT</button></div>";
  }
  async function loadTaskPrefs() {
    if (!S.user) return;
    const uid = S.user.uid;
    try {
      const data = await apiGet("/api/task-prefs");
      if (!stillMe(uid)) return;
      const prefs = data.prefs || {};
      S.taskPrefs = {
        loaded: true,
        hiddenTaskIds: prefs.hiddenTaskIds || [],
        blockedPosterUids: prefs.blockedPosterUids || [],
        followedPosterUids: prefs.followedPosterUids || [],
      };
    } catch (err) { console.warn("task-prefs:", err && err.message); }
  }
  async function toggleTaskPref(kind, taskId) {
    const task = S.tasks.find((t) => t.id === taskId);
    if (!task || S.busy) return;
    const identity = posterIdentity(task);
    const current = kind === "hide" ? S.taskPrefs.hiddenTaskIds.includes(taskId)
      : kind === "block" ? S.taskPrefs.blockedPosterUids.includes(identity)
      : S.taskPrefs.followedPosterUids.includes(identity);
    const on = !current;
    S.busy = true; render();
    try {
      const data = await apiPost("/api/task-prefs/toggle", { kind, taskId, on });
      const prefs = data.prefs || {};
      S.taskPrefs = {
        loaded: true,
        hiddenTaskIds: prefs.hiddenTaskIds || [],
        blockedPosterUids: prefs.blockedPosterUids || [],
        followedPosterUids: prefs.followedPosterUids || [],
      };
      if (kind === "hide") {
        toast(on ? "Job hidden — it will not show in your Tasks list." : "Job unhidden.");
        if (on) S.sheet = null;
      } else if (kind === "block") {
        toast(on ? "Buyer blocked — their jobs will not show in your Tasks list."
          : "Buyer unblocked.");
        if (on) S.sheet = null;
      } else {
        toast(on ? "Following — you will get a notification when this poster posts a new task."
          : "Unfollowed.");
      }
    } catch (err) {
      apiErrorToast(err, "Could not save.", true);
    } finally { S.busy = false; render(); }
  }
  async function sendJobReport(taskId) {
    const reason = ((document.getElementById("job-report-reason") || {}).value || "").trim();
    if (!reason) return toast("Please write the reason for the report.");
    if (S.busy) return;
    S.busy = true; render();
    try {
      const r = await apiPost("/api/job-report", { taskId, reason });
      S.sheet = null;
      toast(r.alreadyReported
        ? "You already reported this job — the admin will check it."
        : "Report sent — the admin will check this job.");
    } catch (err) {
      apiErrorToast(err, "Could not send the report.", true);
    } finally { S.busy = false; render(); }
  }
  // After posting a task from the browser, tell the server so the
  // poster's followers get a notification. Best-effort, never blocks.
  async function notifyFollowersAfterPost(taskId) {
    try { await apiPost("/api/task-posted", { taskId }); }
    catch (err) { console.warn("task-posted:", err && err.message); }
  }

  // Compress screenshot to a data URL that fits a Firestore document (<1MB).
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (!file.type.startsWith("image/")) return reject(new Error("Upload an image file only."));
      if (file.size > 8 * 1024 * 1024) return reject(new Error("Image is too large (max 8MB)."));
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
        if (dataUrl.length > 950000) return reject(new Error("Screenshot is still too large after compression — try a smaller image."));
        resolve(dataUrl);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read the image.")); };
      img.src = url;
    });
  }

  async function submitProof(taskId) {
    const task = S.tasks.find((t) => t.id === taskId);
    if (!task || S.busy) return;
    const reviseSubmissionId = (S.sheet && S.sheet.submissionId) || "";
    const maxPos = Number(task.maxPos) || 1;
    if (!reviseSubmissionId && positionsTaken(taskId) >= maxPos) {
      toast("Your positions on this task are full (" + maxPos + ").");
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
          if (!file && r.required) throw new Error(r.label + " screenshot is required.");
          if (file) screenshotUrl = await fileToDataUrl(file);
        } else {
          const value = captured[i].value;
          if (!value && r.required) throw new Error(r.label + " text proof is required.");
          if (value) textParts.push(value);
        }
      }
      if (reviseSubmissionId) {
        await apiPost("/api/resubmit-proof", {
          submissionId: reviseSubmissionId,
          screenshotUrl,
          textProof: textParts.join("\n"),
        });
        S.sheet = null;
        S.submissionFilter = "pending";
        toast("Proof submitted again — it is in Pending Rating, please wait for review.");
      } else {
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
        toast("Proof submitted — please wait for review.");
      }
      await loadAll();
      S.tab = "tasks";
    } catch (err) {
      toast((err && err.message) || "Could not submit proof.");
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
    if (!rows.length) return '<div class="card empty">No deposit/withdraw history yet.</div>';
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
            esc(txHash) + '" data-msg="Tx hash copied.">Copy</button></div>'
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

  // SproutGigs-style earnings breakdown. Tasks Earnings asal submissions se;
  // Cashback Earnings store orders + shop claims se (server data).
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
      if (status === "pending" || status === "revise") { currentPending += reward; return; }
      if (status !== "approved" || !t) return; // bina date wali monthly bucket mein nahi
      const key = monthKey(new Date(t));
      if (key === currentKey) currentEarned += reward;
      else {
        const bucket = last3.find((m) => m.key === key);
        if (bucket) bucket.amount += reward;
      }
    });
    // Cashback: approved orders+claims by month, pending current mein.
    const cbLast3 = last3.map((m) => ({ key: m.key, label: m.label, amount: 0 }));
    let cbCurrent = 0;
    let cbPending = 0;
    cashbackItems().forEach((x) => {
      const amt = Number(x.cashback) || 0;
      if (!(amt > 0)) return;
      const status = String(x.status || "").toLowerCase();
      if (status === "pending") { cbPending += amt; return; }
      if (status !== "approved") return;
      const t = tsValue(x.reviewedAt) || tsValue(x.createdAt);
      if (!t) return;
      const key = monthKey(new Date(t));
      if (key === currentKey) cbCurrent += amt;
      else {
        const bucket = cbLast3.find((m) => m.key === key);
        if (bucket) bucket.amount += amt;
      }
    });
    return earningsCardHtml("Tasks Earnings", last3, currentEarned, currentPending) +
      earningsCardHtml("Cashback Earnings", cbLast3, round2(cbCurrent), round2(cbPending));
  }


  // ---------------------------------------------------------- store/cashback
  // In-app products (balance se buy, cashback admin approval par) +
  // external shops (link + claim, admin approval par cashback). Saara data
  // server API se aata hai (server-only collections, rules republish nahi).
  const STORE_CATS = [
    ["all", "All"], ["mobile", "Mobile"], ["fashion", "Fashion"],
    ["home", "Home"], ["electronics", "Electronics"], ["other", "Other"],
  ];
  const storeCatLabel = (c) => {
    const f = STORE_CATS.find(([v]) => v === c);
    return f ? f[1] : "Other";
  };
  const storeCashback = (amount, pct) =>
    Math.round(((Number(amount) || 0) * (Number(pct) || 0)) ) / 100;

  async function apiGet(path) {
    const token = await S.user.getIdToken();
    const res = await fetch(path, { headers: { Authorization: "Bearer " + token } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ("Request failed (" + res.status + ")"));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function loadStore() {
    if (!S.user) return;
    const uid = S.user.uid;
    try {
      const [catalog, mine] = await Promise.all([
        apiGet("/api/store/catalog"), apiGet("/api/store/me"),
      ]);
      if (!stillMe(uid)) return;
      S.store.products = catalog.products || [];
      S.store.shops = catalog.shops || [];
      S.store.orders = mine.orders || [];
      S.store.claims = mine.claims || [];
      S.store.error = "";
      S.store.loaded = true;
    } catch (err) {
      S.store.error = err && err.status === 503
        ? "Store is not available yet — it will work after the service account is set on the server."
        : "Could not load the store — refresh and try again.";
      S.store.loaded = true;
    }
    if (S.profile && S.profile.isAdmin) await loadAdminStore();
  }

  async function loadAdminStore() {
    if (!S.user || !(S.profile && S.profile.isAdmin)) return;
    const uid = S.user.uid;
    try {
      const data = await apiGet("/api/store/admin");
      if (!stillMe(uid)) return;
      S.adminStore.products = data.products || [];
      S.adminStore.shops = data.shops || [];
      S.adminStore.orders = data.orders || [];
      S.adminStore.claims = data.claims || [];
      S.adminStore.error = "";
      S.adminStore.loaded = true;
    } catch (err) {
      S.adminStore.error = err && err.status === 503
        ? "Store server par configured nahi hai (service account chahiye)."
        : "Store admin data load nahi ho saka.";
      S.adminStore.loaded = true;
    }
  }

  function cashbackItems() {
    return [...(S.store.orders || []), ...(S.store.claims || [])];
  }
  function cashbackTotals() {
    let earned = 0, pending = 0;
    cashbackItems().forEach((x) => {
      const amt = Number(x.cashback) || 0;
      const st = String(x.status || "").toLowerCase();
      if (st === "approved") earned += amt;
      else if (st === "pending") pending += amt;
    });
    return { earned: round2(earned), pending: round2(pending) };
  }

  function storeEntryCardHtml() {
    const t = cashbackTotals();
    return '<button type="button" class="card store-entry" data-action="open-store">' +
      '<span class="store-entry-ico">\u{1F6CD}</span>' +
      '<span class="store-entry-text"><strong>Store</strong>' +
      '<span class="small muted">Cashback on shopping' +
      (t.earned > 0 ? " · earned " + money2(t.earned) : "") + "</span></span>" +
      '<span class="badge">Cashback</span><span class="store-entry-chev">›</span></button>';
  }

  function productCardHtml(p) {
    const cb = storeCashback(p.price, p.cashbackPct);
    const out = p.stock !== null && p.stock !== undefined && !(Number(p.stock) > 0);
    return '<article class="card product-card">' +
      (p.imageUrl ? '<img class="product-img" alt="" src="' + esc(p.imageUrl) + '" />'
        : '<div class="product-img product-noimg">\u{1F6CD}</div>') +
      "<strong>" + esc(p.name || "Product") + "</strong>" +
      (p.description ? '<p class="small muted" style="margin:4px 0">' + esc(p.description) + "</p>" : "") +
      '<div class="row wrap" style="margin:6px 0"><span class="badge">' + storeCatLabel(p.category) + "</span>" +
      '<span class="badge cashback-badge">' + esc(p.cashbackPct) + "% cashback</span>" +
      (p.stock !== null && p.stock !== undefined
        ? '<span class="small muted">' + (out ? "Out of stock" : "Stock: " + esc(p.stock)) + "</span>" : "") +
      "</div>" +
      '<div class="row spread"><span class="product-price">' + money2(p.price) + "</span>" +
      '<span class="small earn-amt">+' + money2(cb) + " cashback</span></div>" +
      '<button class="btn block" style="margin-top:10px" data-action="store-buy-open" data-id="' +
      esc(p.id) + '"' + (out || S.busy ? " disabled" : "") + ">" +
      (out ? "Out of stock" : "Buy") + "</button></article>";
  }

  function storeProductsHtml() {
    const q = S.storeSearch.trim().toLowerCase();
    const shown = (S.store.products || []).filter((p) =>
      (S.storeCategory === "all" || p.category === S.storeCategory) &&
      (!q || String(p.name || "").toLowerCase().includes(q) ||
        String(p.description || "").toLowerCase().includes(q)));
    return '<label class="field"><input type="search" id="store-search" placeholder="Search products" value="' +
      esc(S.storeSearch) + '" /></label>' +
      "<section>" + chipsHtml("store", STORE_CATS, S.storeCategory) + "</section>" +
      '<section class="store-grid" id="store-products-list">' +
      (shown.length ? shown.map(productCardHtml).join("")
        : '<div class="card empty store-empty"><div class="store-empty-ico">\u{1F6CD}</div>' +
          "<strong>No products yet</strong>" +
          '<p class="small muted" style="margin:6px 0 0">When the admin adds products, they will appear here.</p></div>') +
      "</section>";
  }

  function shopCardHtml(sh) {
    return '<article class="card"><div class="row spread" style="align-items:flex-start">' +
      '<div class="row" style="gap:10px">' +
      (sh.imageUrl ? '<img class="shop-logo" alt="" src="' + esc(sh.imageUrl) + '" />'
        : '<span class="shop-logo shop-noimg">\u{1F3EC}</span>') +
      "<span><strong>" + esc(sh.name || "Shop") + "</strong>" +
      '<div class="small muted">' + storeCatLabel(sh.category) + "</div></span></div>" +
      '<span class="badge cashback-badge">' + esc(sh.cashbackPct) + "% cashback</span></div>" +
      '<div class="row" style="margin-top:12px">' +
      '<a class="btn secondary" style="flex:1;text-align:center" href="' + esc(sh.url) +
      '" target="_blank" rel="noopener noreferrer">Visit shop</a>' +
      '<button class="btn" style="flex:1" data-action="store-claim-open" data-id="' + esc(sh.id) +
      '"' + (S.busy ? " disabled" : "") + ">Claim cashback</button></div></article>";
  }

  function storeShopsHtml() {
    const shops = S.store.shops || [];
    return '<p class="muted small">Go to the shop and make your purchase, then submit your claim here. ' +
      "Cashback will be added to your balance after admin approval.</p>" +
      '<section class="list">' +
      (shops.length ? shops.map(shopCardHtml).join("")
        : '<div class="card empty">No shops yet. When the admin adds shops, they will appear here.</div>') +
      "</section>";
  }

  function myStoreHtml() {
    const orders = S.store.orders || [];
    const claims = S.store.claims || [];
    const filter = S.myStoreFilter;
    const counts = { all: orders.length + claims.length, pending: 0, approved: 0, rejected: 0 };
    [...orders, ...claims].forEach((x) => {
      const k = String(x.status || "").toLowerCase();
      if (k in counts) counts[k]++;
    });
    const show = (x) => filter === "all" || String(x.status || "").toLowerCase() === filter;
    const orderRows = orders.filter(show).map((o) =>
      '<article class="card"><div class="row spread"><strong>\u{1F6CD} ' + esc(o.productName || "Order") +
      "</strong>" + statusPill(o.status) + "</div>" +
      '<div class="small muted">Price ' + money2(o.price) + " · Cashback +" + money2(o.cashback) +
      " (" + esc(o.cashbackPct) + "%) · " + esc(fmtDate(o.createdAt)) + "</div>" +
      (String(o.status).toLowerCase() === "pending"
        ? '<div class="small muted">Cashback will be given after admin approval.</div>' : "") +
      "</article>").join("");
    const claimRows = claims.filter(show).map((c) =>
      '<article class="card"><div class="row spread"><strong>\u{1F3EC} ' + esc(c.shopName || "Shop") +
      "</strong>" + statusPill(c.status) + "</div>" +
      '<div class="small muted">Order ' + money2(c.amount) + " · Cashback +" + money2(c.cashback) +
      " (" + esc(c.cashbackPct) + "%) · " + esc(fmtDate(c.createdAt)) + "</div>" +
      (c.orderRef ? '<div class="small">Order ID: ' + esc(c.orderRef) + "</div>" : "") +
      (c.screenshotUrl ? '<img class="thumb" alt="Claim screenshot" src="' + esc(c.screenshotUrl) + '" />' : "") +
      "</article>").join("");
    return chipsHtml("my-store", [
        ["all", "All", counts.all], ["pending", "Pending", counts.pending],
        ["approved", "Approved", counts.approved], ["rejected", "Rejected", counts.rejected],
      ], filter) +
      '<section class="list" style="margin-top:10px">' +
      (orderRows + claimRows ||
        '<div class="card empty">No orders or cashback claims yet.</div>') +
      "</section>";
  }

  function storeView() {
    const t = cashbackTotals();
    let body = "";
    if (!S.store.loaded) {
      body = '<div class="card empty">Loading store…</div>';
    } else if (S.store.error) {
      body = '<div class="card"><div class="error">' + esc(S.store.error) + "</div>" +
        '<button class="btn secondary block" data-action="store-reload">Try again</button></div>';
    } else if (S.storeTab === "shops") body = storeShopsHtml();
    else if (S.storeTab === "mine") body = myStoreHtml();
    else body = storeProductsHtml();
    return (
      '<section class="card store-banner"><h2>\u{1F6CD} Store — Cashback</h2>' +
        '<p class="small" style="margin:0">Shopping here gives you <strong>cashback</strong> — ' +
        "part of your purchase amount back into your balance. " +
        "Cashback will be given after admin approval.</p></section>" +
      '<section class="card"><div class="earn-grid">' +
        '<div><div class="earn-head">Cashback earned</div>' +
          '<div class="store-amt">' + money2(t.earned) + "</div></div>" +
        '<div><div class="earn-head">Pending</div>' +
          '<div class="store-amt">' + money2(t.pending) + "</div></div>" +
      "</div></section>" +
      "<section>" + chipsHtml("store-tab", [
        ["products", "Store"], ["shops", "Shops"], ["mine", "My orders/claims"],
      ], S.storeTab) + "</section>" +
      body
    );
  }

  function buySheetHtml() {
    const p = (S.store.products || []).find((x) => x.id === S.sheet.id);
    if (!p) return '<div class="card empty">Product not found.</div>';
    const cb = storeCashback(p.price, p.cashbackPct);
    const balance = Number((S.profile || {}).mainBalance) || 0;
    const after = round2(balance - (Number(p.price) || 0));
    return "<h2>Confirm purchase</h2>" +
      '<section class="sg-section">' + sgHead("Order detail") +
      '<div class="row spread earn-row"><span>' + esc(p.name) + "</span><strong>" + money2(p.price) + "</strong></div>" +
      '<div class="row spread earn-row"><span>Cashback (' + esc(p.cashbackPct) + "%)</span>" +
      '<span class="earn-amt">+' + money2(cb) + "</span></div>" +
      '<div class="row spread earn-row"><span>Current balance</span><span>' + money2(balance) + "</span></div>" +
      '<div class="row spread earn-row"><span>Balance after purchase</span><span>' + money2(after) + "</span></div>" +
      '<p class="muted small">The price will be deducted from your balance now. Cashback ' + money2(cb) +
      " will be given after admin approval. If the order is rejected, the full price will be refunded.</p>" +
      (after < 0 ? '<div class="error">Low balance — please deposit first.</div>' : "") +
      "</section>" +
      '<div class="row" style="margin-top:16px">' +
      '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn" data-action="store-buy-confirm" data-id="' + esc(p.id) +
      '" style="flex:1;background:var(--green);color:#fff"' +
      (S.busy || after < 0 ? " disabled" : "") + ">Buy — " + money2(p.price) + "</button></div>";
  }

  function claimSheetHtml() {
    const shops = S.store.shops || [];
    const sel = S.sheet.id || (shops[0] && shops[0].id) || "";
    const shop = shops.find((x) => x.id === sel);
    return "<h2>Claim cashback</h2>" +
      '<section class="sg-section">' + sgHead("Claim detail") +
      '<label class="field">Shop<select id="claim-shop">' +
      shops.map((sh) => '<option value="' + esc(sh.id) + '"' +
        (sh.id === sel ? " selected" : "") + ">" + esc(sh.name) + " — " +
        esc(sh.cashbackPct) + "% cashback</option>").join("") + "</select></label>" +
      '<label class="field">Order amount (USD)<input type="number" id="claim-amount" min="0" step="0.01" inputmode="decimal" placeholder="50" /></label>' +
      '<div class="small muted" id="claim-preview">' +
      (shop ? "Cashback: you will get " + esc(shop.cashbackPct) + "% of the order amount (after admin approval)." : "") +
      "</div>" +
      '<label class="field">Order ID / text proof<input type="text" id="claim-ref" placeholder="Enter order ID" /></label>' +
      '<label class="field">Screenshot (optional)<input type="file" id="claim-file" accept="image/*" /></label>' +
      '<span id="claim-preview-img"></span>' +
      '<p class="muted small">Order ID/text or screenshot — provide at least one. Cashback will be added to your balance after admin approval.</p>' +
      "</section>" +
      '<div class="row" style="margin-top:16px">' +
      '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn" data-action="store-claim-submit" style="flex:1;background:var(--green);color:#fff"' +
      (S.busy ? " disabled" : "") + ">SUBMIT CLAIM</button></div>";
  }

  async function storeBuy(productId) {
    if (S.busy) return;
    S.busy = true; render();
    try {
      const clientRequestId = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      const data = await apiPost("/api/store/buy", { productId, clientRequestId });
      S.sheet = null;
      S.storeTab = "mine";
      toast("Order placed — cashback will be given after admin approval.");
      await loadAll();
      if (data && data.order) { /* state refresh ho gaya loadAll se */ }
    } catch (err) {
      toast((err && err.message) || "Could not place the order.");
    } finally {
      S.busy = false; render();
    }
  }

  async function storeClaimSubmit() {
    if (S.busy) return;
    const shopId = ((document.getElementById("claim-shop") || {}).value || "");
    const amount = Number((document.getElementById("claim-amount") || {}).value);
    const orderRef = ((document.getElementById("claim-ref") || {}).value || "").trim();
    const fileInput = document.getElementById("claim-file");
    const file = fileInput && fileInput.files && fileInput.files[0];
    if (!shopId) return toast("Choose a shop.");
    if (!(amount > 0)) return toast("Enter the correct order amount.");
    if (amount > 10000) return toast("Order amount can be up to $10,000.");
    if (!orderRef && !file) return toast("Provide an order ID/text proof or a screenshot.");
    S.busy = true; render();
    try {
      const screenshotUrl = file ? await fileToDataUrl(file) : "";
      await apiPost("/api/store/claim", { shopId, amount, orderRef, screenshotUrl });
      S.sheet = null;
      S.storeTab = "mine";
      toast("Claim submitted — cashback will be given after admin approval.");
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Could not submit the claim.");
    } finally {
      S.busy = false; render();
    }
  }

  // ------------------------------------------------------- admin store UI
  function storeCatOptionsHtml(sel) {
    return STORE_CATS.filter(([v]) => v !== "all").map(([v, l]) =>
      '<option value="' + v + '"' + (sel === v ? " selected" : "") + ">" + l + "</option>"
    ).join("");
  }

  function adminStoreHtml() {
    if (!S.adminStore.loaded) {
      return '<div class="card empty">Store data load ho raha hai… ' +
        '<button class="btn secondary small-btn" data-action="store-reload">Load karo</button></div>';
    }
    if (S.adminStore.error) {
      return '<div class="card"><div class="error">' + esc(S.adminStore.error) + "</div>" +
        '<button class="btn secondary block" data-action="store-reload">Dobara try karo</button></div>';
    }
    const tab = S.adminStoreTab;
    const pendingOrders = S.adminStore.orders.filter((o) => String(o.status).toLowerCase() === "pending").length;
    const pendingClaims = S.adminStore.claims.filter((c) => String(c.status).toLowerCase() === "pending").length;
    let body = "";
    if (tab === "shops") body = adminShopsHtml();
    else if (tab === "orders") body = adminStoreReviewHtml("order");
    else if (tab === "claims") body = adminStoreReviewHtml("claim");
    else body = adminProductsHtml();
    return "<section>" + chipsHtml("admin-store-tab", [
        ["products", "Products", S.adminStore.products.length],
        ["shops", "Shops", S.adminStore.shops.length],
        ["orders", "Orders", pendingOrders],
        ["claims", "Cashback claims", pendingClaims],
      ], tab) + "</section>" + body;
  }

  function adminProductsHtml() {
    const rows = S.adminStore.products.map((p) =>
      '<article class="card"><div class="row spread" style="align-items:flex-start">' +
      "<span><strong>" + esc(p.name) + "</strong>" +
      '<div class="small muted">' + money2(p.price) + " · " + esc(p.cashbackPct) + "% cashback (+" +
      money2(storeCashback(p.price, p.cashbackPct)) + ") · " + storeCatLabel(p.category) +
      " · Stock: " + (p.stock === null || p.stock === undefined ? "unlimited" : esc(p.stock)) +
      (p.active === false ? " · Hidden" : "") + "</div></span>" +
      (p.imageUrl ? '<img class="shop-logo" alt="" src="' + esc(p.imageUrl) + '" />' : "") + "</div>" +
      '<div class="row" style="margin-top:10px">' +
      '<button class="btn secondary small-btn" data-action="store-product-edit" data-id="' + esc(p.id) + '">Edit</button>' +
      '<button class="btn ghost small-btn danger-text" data-action="store-delete" data-kind="product" data-id="' +
      esc(p.id) + '">Delete</button></div></article>').join("");
    return '<section class="action-row"><button class="btn" data-action="store-product-new">+ Add product</button></section>' +
      '<section class="list">' + (rows || '<div class="card empty">Abhi koi product nahi — "+ Add product" se pehla lagao.</div>') + "</section>";
  }

  function adminShopsHtml() {
    const rows = S.adminStore.shops.map((sh) =>
      '<article class="card"><div class="row spread" style="align-items:flex-start">' +
      "<span><strong>" + esc(sh.name) + "</strong>" +
      '<div class="small muted">' + esc(sh.cashbackPct) + "% cashback · " + storeCatLabel(sh.category) +
      (sh.active === false ? " · Hidden" : "") + "</div>" +
      '<div class="small mono">' + esc(sh.url) + "</div></span>" +
      (sh.imageUrl ? '<img class="shop-logo" alt="" src="' + esc(sh.imageUrl) + '" />' : "") + "</div>" +
      '<div class="row" style="margin-top:10px">' +
      '<button class="btn secondary small-btn" data-action="store-shop-edit" data-id="' + esc(sh.id) + '">Edit</button>' +
      '<button class="btn ghost small-btn danger-text" data-action="store-delete" data-kind="shop" data-id="' +
      esc(sh.id) + '">Delete</button></div></article>').join("");
    return '<section class="action-row"><button class="btn" data-action="store-shop-new">+ Add shop</button></section>' +
      '<section class="list">' + (rows || '<div class="card empty">Abhi koi shop nahi — "+ Add shop" se pehli lagao.</div>') + "</section>";
  }

  function adminStoreReviewHtml(kind) {
    const list = kind === "order" ? S.adminStore.orders : S.adminStore.claims;
    const filter = kind === "order" ? S.adminOrderFilter : S.adminClaimFilter;
    const rows = list
      .filter((x) => filter === "all" || String(x.status).toLowerCase() === filter)
      .map((x) => {
        const pending = String(x.status).toLowerCase() === "pending";
        const title = kind === "order" ? (x.productName || "Order") : (x.shopName || "Shop");
        const detail = kind === "order"
          ? "Price " + money2(x.price) + " · Cashback +" + money2(x.cashback) + " (" + esc(x.cashbackPct) + "%)"
          : "Order " + money2(x.amount) + " · Cashback +" + money2(x.cashback) + " (" + esc(x.cashbackPct) + "%)";
        return '<article class="card"><div class="row spread"><strong>' + esc(title) + "</strong>" +
          statusPill(x.status) + "</div>" +
          '<div class="small muted">' + esc([x.userName, x.userEmail].filter(Boolean).join(" · ") || x.uid) +
          " · " + esc(fmtDate(x.createdAt)) + "</div>" +
          '<div class="small">' + detail + "</div>" +
          (x.orderRef ? '<div class="small">Order ID: ' + esc(x.orderRef) + "</div>" : "") +
          (x.screenshotUrl ? '<img class="thumb review-thumb" alt="Claim screenshot" src="' + esc(x.screenshotUrl) + '" />' : "") +
          (pending
            ? '<div class="row" style="margin-top:10px">' +
              '<button class="btn ghost" data-action="store-review" data-kind="' + kind + '" data-id="' + esc(x.id) +
              '" data-decision="reject" style="flex:1"' + (S.busy ? " disabled" : "") + ">Reject</button>" +
              '<button class="btn success-btn" data-action="store-review" data-kind="' + kind + '" data-id="' + esc(x.id) +
              '" data-decision="approve" style="flex:1"' + (S.busy ? " disabled" : "") + ">Approve</button></div>"
            : "") +
          "</article>";
      }).join("");
    return reviewChipsHtml(kind === "order" ? "admin-order" : "admin-claim", list, filter) +
      '<section class="list" style="margin-top:10px">' +
      (rows || '<div class="card empty">Is filter mein kuch nahi hai.</div>') + "</section>";
  }

  function productFormSheetHtml() {
    const p = S.sheet.id
      ? (S.adminStore.products.find((x) => x.id === S.sheet.id) || {}) : {};
    return "<h2>" + (S.sheet.id ? "Edit product" : "Add product") + "</h2>" +
      '<section class="sg-section">' + sgHead("Product detail") +
      '<label class="field">Name<input type="text" id="sp-name" value="' + esc(p.name || "") + '" placeholder="Product name" /></label>' +
      '<label class="field">Price (USD)<input type="number" id="sp-price" min="0" step="0.01" inputmode="decimal" value="' +
      esc(p.price != null ? p.price : "") + '" placeholder="10" /></label>' +
      '<label class="field">Cashback %<input type="number" id="sp-pct" min="0" max="100" step="0.01" inputmode="decimal" value="' +
      esc(p.cashbackPct != null ? p.cashbackPct : "") + '" placeholder="5" /></label>' +
      '<label class="field">Category<select id="sp-category">' + storeCatOptionsHtml(p.category || "other") + "</select></label>" +
      '<label class="field">Image URL (optional, https)<input type="url" id="sp-image" value="' + esc(p.imageUrl || "") + '" placeholder="https://…" /></label>' +
      '<label class="field">Description (optional)<textarea id="sp-desc" placeholder="Product ki detail">' + esc(p.description || "") + "</textarea></label>" +
      '<label class="field">Stock (khaali = unlimited)<input type="number" id="sp-stock" min="0" step="1" inputmode="numeric" value="' +
      esc(p.stock != null ? p.stock : "") + '" placeholder="Unlimited" /></label>' +
      '<label class="field row" style="align-items:center;gap:8px"><input type="checkbox" id="sp-active"' +
      (p.active === false ? "" : " checked") + " /> Active (users ko dikhe)</label>" +
      "</section>" +
      '<div class="row" style="margin-top:16px">' +
      '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn" data-action="store-product-save" data-id="' + esc(S.sheet.id || "") +
      '" style="flex:1"' + (S.busy ? " disabled" : "") + ">Save product</button></div>";
  }

  function shopFormSheetHtml() {
    const sh = S.sheet.id
      ? (S.adminStore.shops.find((x) => x.id === S.sheet.id) || {}) : {};
    return "<h2>" + (S.sheet.id ? "Edit shop" : "Add shop") + "</h2>" +
      '<section class="sg-section">' + sgHead("Shop detail") +
      '<label class="field">Name<input type="text" id="ss-name" value="' + esc(sh.name || "") + '" placeholder="Shop name" /></label>' +
      '<label class="field">Shop link (https)<input type="url" id="ss-url" value="' + esc(sh.url || "") + '" placeholder="https://shop.example.com" /></label>' +
      '<label class="field">Cashback %<input type="number" id="ss-pct" min="0" max="100" step="0.01" inputmode="decimal" value="' +
      esc(sh.cashbackPct != null ? sh.cashbackPct : "") + '" placeholder="5" /></label>' +
      '<label class="field">Category<select id="ss-category">' + storeCatOptionsHtml(sh.category || "other") + "</select></label>" +
      '<label class="field">Logo URL (optional, https)<input type="url" id="ss-image" value="' + esc(sh.imageUrl || "") + '" placeholder="https://…" /></label>' +
      '<label class="field row" style="align-items:center;gap:8px"><input type="checkbox" id="ss-active"' +
      (sh.active === false ? "" : " checked") + " /> Active (users ko dikhe)</label>" +
      "</section>" +
      '<div class="row" style="margin-top:16px">' +
      '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn" data-action="store-shop-save" data-id="' + esc(S.sheet.id || "") +
      '" style="flex:1"' + (S.busy ? " disabled" : "") + ">Save shop</button></div>";
  }

  const fieldVal = (id) => ((document.getElementById(id) || {}).value || "").trim();

  async function storeProductSave(id) {
    if (S.busy) return;
    const stockRaw = fieldVal("sp-stock");
    const body = {
      id: id || undefined,
      name: fieldVal("sp-name"),
      price: Number(fieldVal("sp-price")),
      cashbackPct: Number(fieldVal("sp-pct")),
      category: fieldVal("sp-category"),
      imageUrl: fieldVal("sp-image"),
      description: fieldVal("sp-desc"),
      stock: stockRaw === "" ? null : Number(stockRaw),
      active: !!((document.getElementById("sp-active") || {}).checked),
    };
    S.busy = true; render();
    try {
      await apiPost("/api/store/admin/product", body);
      S.sheet = null;
      toast("Product save ho gaya.");
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Product save nahi ho saka.");
    } finally { S.busy = false; render(); }
  }

  async function storeShopSave(id) {
    if (S.busy) return;
    const body = {
      id: id || undefined,
      name: fieldVal("ss-name"),
      url: fieldVal("ss-url"),
      cashbackPct: Number(fieldVal("ss-pct")),
      category: fieldVal("ss-category"),
      imageUrl: fieldVal("ss-image"),
      active: !!((document.getElementById("ss-active") || {}).checked),
    };
    S.busy = true; render();
    try {
      await apiPost("/api/store/admin/shop", body);
      S.sheet = null;
      toast("Shop save ho gayi.");
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Shop save nahi ho saki.");
    } finally { S.busy = false; render(); }
  }

  async function storeReview(kind, id, decision) {
    if (S.busy) return;
    S.busy = true; render();
    try {
      const data = await apiPost("/api/store/admin/review", { kind, id, decision });
      toast(decision === "approve"
        ? "Approve ho gaya — cashback " + money2(data.cashback) + " user ko mil gaya."
        : kind === "order"
          ? "Order reject — " + money2(data.refunded) + " user ko refund ho gaya."
          : "Claim reject ho gaya.");
      await loadAll();
    } catch (err) {
      apiErrorToast(err, "Review nahi ho saka.");
    } finally { S.busy = false; render(); }
  }


  function walletView() {
    const p = S.profile || {};
    return (
      '<section class="card balance-card"><div class="muted small">Main balance</div>' +
        '<div class="balance-amount">' + money(p.mainBalance) + "</div>" +
        '<div class="small">Minimum withdrawal ' + money(S.settings.minWithdrawal) + "</div></section>" +
      '<section class="row">' +
        '<button class="btn" data-action="open-sheet" data-sheet="deposit" style="flex:1">Easypaisa Deposit</button>' +
        '<button class="btn secondary" data-action="open-sheet" data-sheet="withdraw" style="flex:1">Withdraw</button>' +
      "</section>" +
      earningsBreakdownHtml() +
      storeEntryCardHtml() +
      // Deposit methods: sirf USDT (BEP20) card + Easypaisa manual sheet.
      // Auto gateway UI band hai (code dormant, purani pending history se check ho sakti hai).
      usdtDepositHtml() +
      '<section><h2 style="margin:0 0 10px">Deposit &amp; Withdraw History</h2>' +
        '<div class="list">' + historyHtml() + "</div></section>"
    );
  }

  // ------------------------------------------- Phase 3: auto deposit UI
  function easypaisaPreviewText(pkr) {
    const rate = Number(S.settings && S.settings.pkrRate) || 0;
    if (!(rate > 0)) return "";
    const usd = (Number(pkr) || 0) / rate;
    return "≈ " + money(Math.round(usd * 100) / 100) + " will be credited (rate Rs " + rate + " / $1)";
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
        body = '<p class="muted small">Easypaisa auto deposit is not available yet — the admin has not set up the gateway. Use manual deposit.</p>';
      } else if (!(rate > 0)) {
        body = '<div class="error">The admin has not set the PKR rate yet (Admin → Settings → PKR rate) — Easypaisa auto deposit will work after the rate is set. Use manual deposit.</div>';
      } else {
        body =
          '<label class="field">Amount (PKR)<input type="number" id="auto-amount" min="0" step="1" inputmode="numeric" placeholder="300" value="' +
            esc(S.autoDepDraft.amount) + '" /></label>' +
          '<div class="small muted" id="easypaisa-preview">' + esc(easypaisaPreviewText(S.autoDepDraft.amount)) + "</div>" +
          '<label class="field">Easypaisa phone number<input type="tel" id="auto-phone" inputmode="tel" autocomplete="tel" placeholder="03xx-xxxxxxx" value="' +
            esc(S.autoDepDraft.phone) + '" /></label>' +
          (cfg.easypaisaTestMode ? '<div class="notice">Test mode is on — no real money will be deducted.</div>' : "") +
          '<button class="btn block" data-action="gateway-pay" ' + (S.busy ? "disabled" : "") + ">Pay with Easypaisa</button>";
      }
    } else {
      if (!cfg.binancePayConfigured) {
        body = '<p class="muted small">Binance Pay auto deposit is not available yet — the admin has not set up the gateway. Use manual deposit.</p>';
      } else {
        body =
          '<label class="field">Amount ($)<input type="number" id="auto-amount" min="0" step="0.01" inputmode="decimal" placeholder="1" value="' +
            esc(S.autoDepDraft.amount) + '" /></label>' +
          (cfg.binancePayTestMode ? '<div class="notice">Test mode is on — no real money will be deducted.</div>' : "") +
          '<button class="btn block" data-action="gateway-pay" ' + (S.busy ? "disabled" : "") + ">Pay with Binance Pay</button>";
      }
    }
    // Pending payment (is session ka) — instructions + Check & credit.
    let pendingHtml = "";
    const pend = S.gatewayPending;
    if (pend && pend.paymentId) {
      pendingHtml = '<div class="notice" style="margin-top:12px">' +
        "<strong>Payment is pending — " + esc(methodLabel(pend)) + " · " + money(pend.amountUsd) +
        (pend.amountPkr ? " (Rs " + esc(pend.amountPkr) + ")" : "") + "</strong>" +
        (pend.instructions ? '<div style="margin-top:6px">' + esc(pend.instructions) + "</div>" : "") +
        (pend.checkoutUrl
          ? '<div style="margin-top:8px"><a class="btn secondary small-btn" href="' + esc(pend.checkoutUrl) +
            '" target="_blank" rel="noopener noreferrer">Open payment page</a></div>'
          : "") +
        (pend.qrContent
          ? '<div class="code-box mono" style="margin-top:8px">' + esc(pend.qrContent) + "</div>" +
            '<button class="btn ghost small-btn" data-action="copy-text" data-text="' + esc(pend.qrContent) +
            '" data-msg="QR content copied.">Copy QR content</button>'
          : "") +
        '<div class="small" style="margin-top:8px">After making the payment, tap the button below — the server will verify it itself and credit your balance.</div>' +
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
      '<p class="muted small">Pay through the gateway — as soon as the payment is confirmed, your balance will be credited automatically, no admin approval needed.</p>' +
      '<div class="chips">' +
        gwBtn("binance-pay", "Binance Pay", cfg.binancePayConfigured) +
        gwBtn("easypaisa", "Easypaisa", cfg.easypaisaConfigured) +
      "</div>" +
      (!cfg.binancePayConfigured && !cfg.easypaisaConfigured
        ? '<p class="muted small" style="margin-top:10px">Auto deposit is not available yet — the admin has not set up the gateway. Use the Manual Deposit above.</p>'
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
    if (!(amount > 0)) return toast(gateway === "easypaisa" ? "Enter the correct amount in PKR." : "Enter the correct amount.");
    if (gateway === "easypaisa") {
      if (!((Number(S.settings.pkrRate) || 0) > 0))
        return toast("The admin has not set the PKR rate yet.");
      if (!phone) return toast("Enter your Easypaisa phone number.");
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
      S.gatewayMessage = "Payment created — pay as instructed, then tap 'Check & credit'.";
      await loadAll();
    } catch (err) {
      if (err && (err.code === "gateway-not-configured" || err.status === 503)) {
        S.gatewayMessage = "This gateway is not available yet — the admin has not set up the gateway. Use manual deposit.";
        await loadServerConfig();
      } else {
        S.gatewayMessage = (err && err.message) || "Could not create the payment.";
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
        toast("Payment confirmed — " + money(r.amount) + " credited to your balance.");
        await loadAll();
      } else {
        S.gatewayMessage = "Payment is not confirmed yet — first complete the payment on the gateway, then tap 'Check & credit' again.";
        toast("Payment is not confirmed yet.");
      }
    } catch (err) {
      S.gatewayMessage = (err && err.message) || "Could not check the payment.";
    } finally { S.busy = false; render(); }
  }

  // ---------------------------------------------- Phase 3: USDT deposit
  function usdtDepositHtml() {
    const address = (S.settings && S.settings.usdtReceivingAddress || "").trim();
    const network = usdtNetworkLabel();
    if (!address) {
      return '<section class="card"><h2>USDT (BEP20) deposit</h2>' +
        '<p class="muted small">The admin has not set a USDT (BEP20) address yet — this deposit is not available yet. Use Easypaisa deposit.</p></section>';
    }
    const bySender = S.usdtDepDraft.mode !== "txid";
    return '<section class="card"><h2>USDT (BEP20) deposit</h2>' +
      '<p class="muted small">Send USDT on the <strong>' + network + '</strong> network to the address below, then enter the amount and your sending wallet address to verify — no txid is needed, the app will find the payment itself and credit you.</p>' +
      '<div class="small muted">Network: <strong>' + network + "</strong></div>" +
      '<div class="code-box mono">' + esc(address) + "</div>" +
      '<button class="btn secondary small-btn" data-action="copy-text" data-text="' + esc(address) +
        '" data-msg="USDT address copied.">Copy address</button>' +
      '<div class="warn" style="margin-top:12px">Only send on the correct network (' + network +
        ') — money sent on the wrong network cannot be recovered.</div>' +
      '<p class="muted small">If you sent it from your own wallet, enter the address; if you sent it from Binance/an exchange, use the txid method.</p>' +
      (bySender
        ? '<label class="field">Amount ($)<input type="number" id="usdt-amount" min="0" step="0.01" inputmode="decimal" placeholder="1" value="' +
            esc(S.usdtDepDraft.amount) + '" /></label>' +
          '<label class="field">Sender wallet address<input type="text" id="usdt-sender" autocomplete="off" placeholder="' +
            "0x…" + '" value="' +
            esc(S.usdtDepDraft.sender) + '" /></label>'
        : '<label class="field">Transaction ID (txid)<input type="text" id="usdt-txid" autocomplete="off" placeholder="0x…" value="' +
            esc(S.usdtDepDraft.txid) + '" /></label>' +
          '<label class="field">Amount ($)<input type="number" id="usdt-amount" min="0" step="0.01" inputmode="decimal" placeholder="1" value="' +
            esc(S.usdtDepDraft.amount) + '" /></label>') +
      '<button class="btn block" data-action="usdt-verify-deposit" ' + (S.busy ? "disabled" : "") +
        ">Verify &amp; credit</button>" +
      '<button class="btn secondary small-btn" data-action="usdt-deposit-mode" data-mode="' +
        (bySender ? "txid" : "sender") + '">' +
        (bySender ? "Verify with txid" : "Verify with address (without txid)") +
        "</button></section>";
  }

  async function usdtVerifyDeposit() {
    if (S.busy) return;
    const bySender = S.usdtDepDraft.mode !== "txid";
    const txid = String(S.usdtDepDraft.txid || "").trim();
    const senderAddress = String(S.usdtDepDraft.sender || "").trim();
    const amount = Number(S.usdtDepDraft.amount);
    if (!(amount > 0)) return toast("Enter the correct amount.");
    if (bySender && !senderAddress) return toast("Enter the sender wallet address.");
    if (!bySender && !txid) return toast("Enter the transaction ID (txid).");
    S.busy = true; render();
    try {
      const r = bySender
        ? await apiPost("/api/usdt/verify-deposit-by-sender", { amount, senderAddress })
        : await apiPost("/api/usdt/verify-deposit", { txid, amount });
      S.usdtDepDraft = { txid: "", amount: "", sender: "", mode: S.usdtDepDraft.mode };
      toast("USDT deposit confirmed — " + money(r.amount != null ? r.amount : amount) + " credited.");
      await loadAll();
    } catch (err) {
      // Refusals (wrong amount/address, unconfirmed, reused txid) server
      // clear message mein deta hai — waisa hi dikhao.
      toast((err && err.message) || "Could not verify the USDT deposit.");
    } finally { S.busy = false; render(); }
  }

  function depositSheetHtml() {
    const s = S.settings || {};
    const instructions = s.depositInstructions || s.manualDepositInstructions || "";
    return "<h2>Easypaisa deposit</h2>" +
      '<p class="muted small">First send the payment by Easypaisa, then submit your request here. Your balance will be credited when the admin approves.</p>' +
      (instructions ? '<div class="notice">' + esc(instructions) + "</div>" : "") +
      '<div class="small muted">Method: <strong>Easypaisa</strong></div>' +
      '<label class="field">Amount ($)<input type="number" id="dep-amount" min="0" step="0.01" inputmode="decimal" placeholder="1" /></label>' +
      '<label class="field">Reference / transaction ID<span class="hint">Enter the payment reference</span>' +
        '<input type="text" id="dep-reference" placeholder="Reference" /></label>' +
      '<label class="field">Payment screenshot (optional)<input type="file" id="dep-file" accept="image/*" /></label>' +
      '<div class="row" style="margin-top:16px">' +
        '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
        '<button class="btn" data-action="submit-deposit" style="flex:1" ' + (S.busy ? "disabled" : "") + ">SUBMIT</button></div>";
  }

  async function submitDeposit() {
    if (S.busy) return;
    const method = "Easypaisa"; // deposit sirf Easypaisa manual ya USDT (BEP20) card se
    const amount = Number(document.getElementById("dep-amount").value);
    const reference = document.getElementById("dep-reference").value.trim();
    const file = (document.getElementById("dep-file").files || [])[0];
    if (!(amount > 0)) return toast("Enter the correct amount.");
    if (!reference && !file) return toast("A reference or screenshot is required.");
    S.busy = true; render();
    try {
      const screenshotUrl = file ? await fileToDataUrl(file) : "";
      await db.collection("deposits").add({
        uid: S.user.uid, amount, method, reference, screenshotUrl,
        status: "pending", createdAt: TS(),
      });
      S.sheet = null;
      toast("Deposit request submitted — please wait for admin approval.");
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Deposit request could not be sent.");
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
        ? '<div class="notice">USDT (BEP20) auto withdraw is on — the amount will be sent to your wallet address right away, no admin approval needed. Minimum ' +
          money(min) + ".</div>"
        : '<p class="muted small">Minimum ' + money(min) +
          ". Payment is made within 7 business days after admin approval.</p>") +
      '<label class="field">Method<select id="wd-method">' +
        '<option value="Easypaisa"' + (d.method === "Easypaisa" ? " selected" : "") + ">Easypaisa</option>" +
        '<option value="Binance USDT"' + (d.method === "Binance USDT" ? " selected" : "") + ">USDT (BEP20)</option></select></label>" +
      '<label class="field">' + (isAuto ? "USDT wallet address" : "Account") +
        '<span class="hint">' + (isAuto
          ? "BEP20 network: enter your own USDT (BEP20) address (Binance or wallet) — money sent to a wrong address or network cannot be recovered"
          : (d.method === "Binance USDT" ? "Your USDT (BEP20) address (Binance or wallet) — enter it only here, not in chat" : "Your Easypaisa number — enter it only here, not in chat")) + "</span>" +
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
      '<p class="muted">' + money(S.sheet.amount) + " USDT has been sent to your wallet address.</p>" +
      (txHash
        ? '<div class="small muted">Transaction hash</div><div class="code-box mono">' + esc(txHash) + "</div>" +
          '<button class="btn secondary small-btn" data-action="copy-text" data-text="' + esc(txHash) +
          '" data-msg="Tx hash copied.">Copy tx hash</button>'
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
    if (!account) return toast(isAuto ? "Enter your USDT wallet address." : "Enter your account.");
    const min = isAuto ? usdtAutoWithdrawMin() : S.settings.minWithdrawal;
    if (!(amount >= min))
      return toast("Minimum withdrawal is " + money(min) + ".");
    if (amount > (Number(p.mainBalance) || 0)) return toast("Low balance.");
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
        toast("Withdrawal sent ✓");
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
        toast("Withdrawal request submitted — payment will be made within 7 business days after approval.");
        await loadAll();
      }
    } catch (err) {
      if (err && (err.code === "upgrade-first" || err.status === 403)) {
        S.sheet = { type: "upgrade-first" };
      } else {
        // Insufficient hot wallet/gas/balance/minimum — server ka clear message.
        toast((err && err.message) || "Could not make the withdrawal.");
      }
    } finally { S.busy = false; render(); }
  }

  function upgradeFirstSheetHtml() {
    return "<h2>Upgrade first</h2>" +
      '<p class="muted">Upgrade your account first to withdraw — the fee of ' +
      money(S.settings.upgradeFee) + " will be deducted from your main balance.</p>" +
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

  // Referral email masked dikhta hai (ro***@gmail.com) — search phir bhi
  // pooray email par chalta hai, sirf display mask hai.
  const maskEmail = (email) => {
    const e = String(email || "").trim();
    const at = e.lastIndexOf("@");
    if (at <= 0) return e ? "***" : "";
    const local = e.slice(0, at);
    const domain = e.slice(at + 1);
    const head = local.slice(0, Math.min(2, local.length));
    return head + "***@" + domain;
  };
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
    if (!shown.length) return '<div class="card empty">No team member matched.</div>';
    return shown.map((r) =>
      '<article class="card"><div class="row spread"><strong>' + esc(r.referredName || "Member") + "</strong>" +
      (referralUpgraded(r) ? '<span class="badge upgraded">★ Upgraded</span>' : statusPill(r.status)) + "</div>" +
      '<div class="small" style="word-break:break-all">' + esc(maskEmail(r.referredEmail)) + "</div>" +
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
        '<p class="muted small">When a referred member upgrades, you get a ' + money(S.settings.referralBonus) +
        " bonus, plus 10% commission on their task earnings.</p></section>" +
      '<section><h2 style="margin:0 0 10px">My referrals</h2>' +
        chipsHtml("team", [
          ["all", "All", counts.all],
          ["upgraded", "Upgraded", counts.upgraded],
          ["not-upgraded", "Not upgraded", counts["not-upgraded"]],
        ], S.teamFilter) +
        '<label class="field"><input type="search" id="team-search" placeholder="Search by name or email" value="' +
        esc(S.teamSearch) + '" /></label>' +
        '<div class="list" id="team-list">' + teamListHtml() + "</div></section>"
    );
  }

  function adminView() {
    if (!isStaffUser()) {
      return '<section class="card"><h2>Admin</h2><p class="muted">Ye section sirf admin/employee ke liye hai.</p></section>';
    }
    if (!isAdminUser()) {
      // Employee: review queues + Admin templates (read-only, post as-is).
      const empSections = [["review", "Review queues"], ["templates", "Templates"], ["referral-list", "Referral list"]];
      const empChips = '<div class="chips section-chips">' + empSections.map(([id, label]) =>
        '<button type="button" class="chip' + (S.employeeSection === id ? " active" : "") +
        '" data-action="employee-section" data-section="' + id + '">' + label + "</button>").join("") + "</div>";
      const empBody = S.employeeSection === "templates"
        ? employeeTemplatesHtml()
        : S.employeeSection === "referral-list" ? referralListHtml() : reviewQueuesHtml();
      return '<section class="row spread"><h2 style="margin:0">Employee</h2>' +
        '<span class="badge">Employee</span></section>' +
        "<section>" + empChips + "</section>" + empBody;
    }
    const sections = [
      ["review", "Review queues"], ["post", "Post a Task"], ["jobs", "My Jobs"],
      ["templates", "Templates"], ["proofs", "All submissions/Proofs"], ["referral-list", "Referral list"], ["reports", "Reports"], ["internet-reward", "Internet Reward"],
      ["users", "Users"], ["store", "Store"], ["settings", "Settings"], ["announcement", "Announcement"],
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
    else if (S.adminSection === "referral-list") body = referralListHtml();
    else if (S.adminSection === "reports") body = adminReportsHtml();
    else if (S.adminSection === "internet-reward") body = adminInternetClaimsHtml();
    else if (S.adminSection === "users") body = usersHtml();
    else if (S.adminSection === "store") body = adminStoreHtml();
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
  function apiErrorToast(err, fallback, userFacing) {
    if (err && err.status === 503) {
      toast(userFacing
        ? "Server settlement is not configured yet — this will work after the service account is set on the server."
        : "Server settlement not configured yet — server par service account set honay ke baad ye chalega.");
    } else if (err && err.status === 409) {
      toast(userFacing ? "This has already been reviewed." : "Ye pehle hi review ho chuka hai.");
    } else {
      toast((err && err.message) || fallback || (userFacing ? "Could not complete the request." : "Request nahi ho saki."));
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

  const usdtNetworkLabel = () => "BEP20"; // sirf BEP20 USDT
  const shortHash = (h) => {
    const v = String(h || "");
    return v.length > 18 ? v.slice(0, 10) + "…" + v.slice(-8) : v;
  };
  function methodLabel(r) {
    const raw = String((r && (r.gateway || r.method)) || "").trim();
    const k = raw.toLowerCase();
    if (k === "binance-pay" || k === "binance pay") return "Binance Pay";
    if (k === "easypaisa") return "Easypaisa";
    if (k === "usdt" || k === "usdt-wallet" || k === "usdt (wallet)" || k === "binance usdt") return "USDT (BEP20)";
    return raw;
  }
  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(String(text || ""));
      toast(okMsg || "Copied.");
    } catch (err) {
      toast("Could not copy — please copy it manually.");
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
      await handleLogout();
      toast("Auto logout — please log in again");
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
    if (!stillMe(uid)) return;
    const byId = {};
    snaps.forEach((snap) => docsOf(snap).forEach((d) => { byId[d.id] = d; }));
    S.posterSubmissions = Object.values(byId).sort(byNewest);
  }

  async function loadStaffData() {
    const uid = S.user && S.user.uid;
    // Employees review task submissions only — deposits/withdrawals are
    // admin-only, so don't even load those collections for employees.
    const moneyQueues = isAdminUser();
    const [subs, deps, wds, users] = await Promise.all([
      safeGet(db.collection("task_submissions").get(), null),
      moneyQueues ? safeGet(db.collection("deposits").get(), null) : null,
      moneyQueues ? safeGet(db.collection("withdraws").get(), null) : null,
      safeGet(db.collection("users").get(), null),
    ]);
    if (!stillMe(uid)) return;
    S.staff = {
      submissions: docsOf(subs).sort(byNewest),
      deposits: docsOf(deps).sort(byNewest),
      withdraws: docsOf(wds).sort(byNewest),
      users: docsOf(users),
    };
    S.staffLoaded = true;
    if ((!subs || (moneyQueues && (!deps || !wds))) && !S.staffToastShown) {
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
    const c = { all: list.length, pending: 0, approved: 0, rejected: 0, revise: 0 };
    list.forEach((x) => { const k = normStatus(x); if (k in c) c[k]++; });
    return c;
  }
  const filterByStatus = (list, f) => list.filter((x) => f === "all" || normStatus(x) === f);
  function reviewChipsHtml(kind, list, active, submission) {
    const c = statusCounts(list);
    if (submission) {
      return chipsHtml(kind, [
        ["all", "All Tasks", c.all],
        ["approved", "Satisfied", c.approved],
        ["rejected", "Not Satisfied", c.rejected],
        ["pending", "Pending Rating", c.pending],
        ["revise", "Needs Revise", c.revise],
      ], active);
    }
    return chipsHtml(kind, [
      ["all", "All", c.all], ["pending", "Pending", c.pending],
      ["approved", "Approved", c.approved], ["rejected", "Rejected", c.rejected],
    ], active);
  }
  // Review buttons for a submission: pending -> Reject / Needs Revise /
  // Approve; revise -> sirf Reject (approve naye proof ke baghair nahi,
  // worker dobara proof bhej raha hai).
  function submissionReviewButtonsHtml(source, kind, s) {
    const st = normStatus(s);
    const decide = source === "poster"
      ? 'data-action="poster-decide" data-id="' + esc(s.id) + '"'
      : 'data-action="staff-decide" data-kind="' + kind + '" data-id="' + esc(s.id) + '"';
    const reviseBtn = '<button class="btn secondary" data-action="open-revise-reason" data-source="' +
      source + '" data-kind="' + (kind || "") + '" data-id="' + esc(s.id) +
      '" style="flex:1" ' + (S.busy ? "disabled" : "") + ">Needs Revise</button>";
    if (st === "pending") {
      return '<div class="row wrap" style="margin-top:12px">' +
        '<button class="btn ghost" ' + decide + ' data-decision="reject" style="flex:1" ' +
        (S.busy ? "disabled" : "") + ">Reject</button>" + reviseBtn +
        '<button class="btn success-btn" ' + decide + ' data-decision="approve" style="flex:1" ' +
        (S.busy ? "disabled" : "") + ">Approve</button></div>";
    }
    if (st === "revise") {
      return '<p class="small muted" style="margin-top:10px">' +
        (source === "poster"
          ? "The worker is revising the proof — it will move to Pending Rating when the new proof arrives."
          : "Worker proof revise kar raha hai — dobara proof aane par Pending Rating mein aa jayega.") + "</p>" +
        '<div class="row" style="margin-top:8px">' +
        '<button class="btn ghost" ' + decide + ' data-decision="reject" style="flex:1" ' +
        (S.busy ? "disabled" : "") + ">Reject</button></div>";
    }
    return "";
  }
  function reviseReasonSheetHtml() {
    const poster = S.sheet && S.sheet.source === "poster";
    return "<h2>Needs Revise</h2>" +
      '<p class="muted small">' + (poster
        ? "Write the reason for the worker — what to fix and submit again. No money will be deducted, and the slot stays with them."
        : "Worker ko wajah likho — kya theek karke dobara bhejna hai. Paisa nahi katega, slot usi ke paas rahega.") + "</p>" +
      '<label class="field">' + (poster ? "Reason" : "Wajah") + '<textarea id="revise-reason" maxlength="500" ' +
      'placeholder="' + (poster
        ? "Example: The screenshot is not clear, please send a clear screenshot again"
        : "Maslan: Screenshot saaf nahi hai, dobara clear screenshot bhejo") + '"></textarea></label>' +
      '<div class="row" style="margin-top:16px">' +
      '<button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn" data-action="send-revise" style="flex:1" ' +
      (S.busy ? "disabled" : "") + ">" + (poster ? "Request revise" : "Revise maango") + "</button></div>";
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
  // Own profile page (SproutGigs-style). Stats come from
  // GET /api/my-profile (own uid only). No referral code here —
  // that stays on the Team page only.
  async function loadMyProfile() {
    if (S.myProfile.loading) return;
    S.myProfile.loading = true;
    try {
      const data = await apiGet("/api/my-profile");
      S.myProfile = { loaded: true, loading: false, error: "", data: data.profile || null };
    } catch (err) {
      S.myProfile = {
        loaded: true, loading: false, data: null,
        error: err && err.status === 503
          ? "Profile stats are not available yet — they will work after the service account is set on the server."
          : "Could not load profile stats. Please refresh and try again.",
      };
    }
    if (S.page && S.page.name === "profile") render();
  }
  const profileMoney = (n) => "$" + (Number(n) || 0).toFixed(2);
  const profileRow = (label, value, strong) =>
    '<div class="row spread profile-row"><span>' + esc(label) + "</span>" +
    '<span class="profile-value' + (strong ? " profile-strong" : "") + '">' +
    esc(value) + "</span></div>";
  const levelHint = (level, unit) => {
    if (!level) return "";
    if (level.nextAt == null) return "Highest level reached.";
    return level.remaining + " more " + unit + " to Level " + (level.level + 1) + ".";
  };
  function profileView() {
    const p = S.profile || {};
    const d = S.myProfile.data;
    if (!S.myProfile.loaded && !S.myProfile.loading) loadMyProfile();
    const name = (d && d.name) || p.name || "Member";
    const email = (d && d.email) || p.email || (S.user && S.user.email) || "";
    const memberMs = (d && d.memberSince) || tsValue(p.createdAt);
    const memberText = memberMs
      ? new Date(memberMs).toLocaleDateString("en-GB", { month: "long", year: "numeric" }) +
        " (" + memberSinceText(memberMs) + ")"
      : "—";
    const badges =
      ((d ? d.upgraded : p.upgradeStatus) ? '<span class="badge upgraded">★ Upgraded</span>' : "") +
      ((d ? d.isAdmin : p.isAdmin) ? '<span class="badge">Admin</span>' : "") +
      ((d ? d.isEmployee : p.isEmployee) ? '<span class="badge">Employee</span>' : "");
    let html = '<section class="card profile-head">' +
      '<div class="profile-name">' + esc(name) + "</div>" +
      (email ? '<div class="muted small">' + esc(email) + "</div>" : "") +
      '<div class="row wrap" style="margin-top:8px">' + badges + "</div>" +
      profileRow("Member Since", memberText) +
      "</section>";
    // Upgrade + Cashback status cards. Server data when loaded, local
    // state (own upgrades/store records) as fallback while loading.
    const up = (d && d.upgrade) || {};
    const isUpgraded = d ? (up.upgraded != null ? up.upgraded : d.upgraded)
      : p.upgradeStatus === true;
    const localRecord = (S.upgrades || []).slice().sort(byNewest).pop() || null;
    const upgradeDate = up.date || (localRecord ? tsValue(localRecord.createdAt) : 0);
    const upgradeFeePaid = up.fee != null ? up.fee
      : (localRecord ? Number(localRecord.amount) || 0 : 0);
    html += '<section class="card"><h2>Upgrade Status</h2>' +
      profileRow("Status", isUpgraded ? "★ Upgraded ✓" : "Not upgraded", true) +
      (isUpgraded && upgradeDate
        ? profileRow("Upgraded on", fmtDate(upgradeDate)) : "") +
      (isUpgraded && upgradeFeePaid > 0
        ? profileRow("Fee paid", profileMoney(upgradeFeePaid)) : "") +
      (!isUpgraded
        ? '<p class="muted small">Upgrade to unlock withdrawals. ' +
          profileMoney(S.settings.upgradeFee) +
          " will be deducted from your main balance.</p>" +
          '<button class="btn block" data-action="upgrade"' +
          (S.busy ? " disabled" : "") + ">Upgrade now — " +
          money(S.settings.upgradeFee) + "</button>"
        : "") +
      "</section>";
    const cbServer = (d && d.cashback) || null;
    const cbLocal = cashbackTotals();
    const cbCounts = { approved: 0, pending: 0 };
    cashbackItems().forEach((x) => {
      const st = String(x.status || "").toLowerCase();
      if (st === "approved") cbCounts.approved++;
      else if (st === "pending") cbCounts.pending++;
    });
    html += '<section class="card"><h2>Cashback Status</h2>' +
      profileRow("Cashback Earned",
        profileMoney(cbServer ? cbServer.earned : cbLocal.earned), true) +
      profileRow("Cashback Pending",
        profileMoney(cbServer ? cbServer.pending : cbLocal.pending)) +
      profileRow("Approved orders/claims",
        cbServer ? cbServer.approvedCount || 0 : cbCounts.approved) +
      profileRow("Pending orders/claims",
        cbServer ? cbServer.pendingCount || 0 : cbCounts.pending) +
      '<button class="btn ghost block" data-action="open-store">Open Store</button>' +
      "</section>";
    if (S.myProfile.loading || !S.myProfile.loaded) {
      return html + '<section class="card"><p class="muted">Loading your performance…</p></section>';
    }
    if (S.myProfile.error || !d) {
      return html + '<section class="card"><p class="muted">' +
        esc(S.myProfile.error || "Could not load profile stats.") + "</p>" +
        '<button class="btn ghost" data-action="profile-reload">Try again</button></section>';
    }
    const f = d.freelancer || {};
    const b = d.buyer || {};
    html += '<section class="card"><h2>Freelancer Performance</h2>' +
      profileRow("Tasks Done", f.tasksDone || 0) +
      profileRow("Satisfied", f.satisfied || 0, true) +
      profileRow("Not Satisfied", f.notSatisfied || 0) +
      profileRow("Pending Rating", f.pendingRating || 0) +
      ((f.needsRevise || 0) ? profileRow("Needs Revise", f.needsRevise) : "") +
      profileRow("Earned", profileMoney(f.earned), true) +
      profileRow("Earned/Task", profileMoney(f.earnedPerTask)) +
      '<div class="row spread profile-row"><span>Freelancer Level</span>' +
        '<span class="badge level-badge">' + esc((f.level && f.level.label) || "LEVEL 0 < starter >") + "</span></div>" +
      '<p class="muted small">' + esc(levelHint(f.level, "Satisfied tasks")) + "</p>" +
      "</section>";
    html += '<section class="card"><h2>Buyer Performance</h2>' +
      profileRow("Jobs Started", b.jobsStarted || 0) +
      profileRow("Tasks Paid", b.tasksPaid || 0, true) +
      profileRow("Avg. Payment", profileMoney(b.avgPayment)) +
      profileRow("Jobs Finished", b.jobsFinished || 0) +
      profileRow("Tasks Satisfied",
        b.satisfiedPct == null ? "—" : Number(b.satisfiedPct).toFixed(2) + "%", true) +
      '<div class="row spread profile-row"><span>Buyer Level</span>' +
        '<span class="badge level-badge">' + esc((b.level && b.level.label) || "LEVEL 0 < starter >") + "</span></div>" +
      '<p class="muted small">' + esc(levelHint(b.level, "Tasks Paid")) + "</p>" +
      "</section>";
    html += '<p class="muted small">Levels: Level 1 at 10, Level 2 at 50, ' +
      "Level 3 at 200, Level 4 at 1000, Level 5 at 5000 — Satisfied tasks " +
      "for Freelancer Level, Tasks Paid for Buyer Level.</p>";
    return html;
  }
  // Internet Reward page: Zong 50 GB for 100 approved "Task N/100"
  // Admin tasks in the current month. Progress + claim come from
  // /api/internet-reward (server counts; claim only at 100/100).
  async function loadInternetReward() {
    if (S.internetReward.loading) return;
    S.internetReward.loading = true;
    try {
      const data = await apiGet("/api/internet-reward");
      S.internetReward = { loaded: true, loading: false, error: "", data };
    } catch (err) {
      S.internetReward = {
        loaded: true, loading: false, data: null,
        error: err && err.status === 503
          ? "Internet Reward is not available yet — it will work after the service account is set on the server."
          : "Could not load your Internet Reward progress. Please refresh and try again.",
      };
    }
    if (S.page && S.page.name === "internet-reward") render();
  }
  async function submitInternetRewardClaim() {
    if (S.busy) return;
    const input = document.getElementById("internet-reward-number");
    const zongNumber = input ? input.value.trim() : S.internetRewardNumber.trim();
    if (!zongNumber) { toast("Please write your Zong number first."); return; }
    S.internetRewardNumber = zongNumber;
    S.busy = true; render();
    try {
      await apiPost("/api/internet-reward/claim", { zongNumber });
      toast("Claim submitted. Your Zong 50 GB package will be sent to " + zongNumber + ".");
      S.internetReward.loaded = false;
      await loadInternetReward();
    } catch (err) {
      toast((err && err.message) || "Claim could not be submitted. Please try again.");
    } finally { S.busy = false; render(); }
  }
  // Reward is sent on the 2nd of every month (Pakistan time). Next date:
  // this month's 2nd if today is before it, otherwise next month's 2nd.
  function nextRewardDateText() {
    const parts = new Intl.DateTimeFormat("en-GB", {
      day: "numeric", month: "numeric", year: "numeric", timeZone: "Asia/Karachi",
    }).formatToParts(new Date());
    const get = (t) => Number(parts.find((p) => p.type === t).value);
    let year = get("year"), month = get("month");
    if (get("day") >= 2) { month += 1; if (month > 12) { month = 1; year += 1; } }
    return new Date(Date.UTC(year, month - 1, 2)).toLocaleDateString("en-GB",
      { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  }
  function internetRewardView() {
    const st = S.internetReward;
    if (!st.loaded && !st.loading) loadInternetReward();
    let html = '<section class="card"><h2>Zong 50 GB Internet Reward</h2>' +
      '<p class="muted">Complete 100 Admin tasks (Task 1/100 to Task 100/100) ' +
      "in one month and get a Zong 50 GB internet package. Only approved " +
      "(Satisfied) tasks count. The package is sent to your Zong number " +
      "after you claim it here.</p>" +
      '<p class="muted"><strong>Reward date: 2nd of every month.</strong> ' +
      "The Zong 50 GB package is sent on the 2nd of every month. " +
      "Next reward date: <strong>" + nextRewardDateText() + "</strong>.</p>";
    if (st.loading || !st.loaded) {
      return html + '<p class="muted">Loading your progress…</p></section>';
    }
    if (st.error || !st.data) {
      return html + '<p class="muted">' + esc(st.error || "Could not load your progress.") + "</p>" +
        '<button class="btn ghost" data-action="internet-reward-reload">Try again</button></section>';
    }
    const d = st.data;
    const progress = Math.min(100, Math.max(0, Number(d.progress) || 0));
    const remaining = Math.max(0, 100 - progress);
    const monthDay = (ms) => new Date(ms).toLocaleDateString("en-GB",
      { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Karachi" });
    const monthText = d.monthStart && d.monthEnd
      ? monthDay(d.monthStart) + " – " + monthDay(d.monthEnd - 86400000)
      : "";
    html += (monthText ? profileRow("This month", monthText) : "") +
      profileRow("Your progress", progress + "/100 tasks", true) +
      '<div class="progress-bar"><div class="progress-fill" style="width:' +
      progress + '%"></div></div>';
    if (d.claim) {
      html += '<p class="muted">You have claimed this month\'s reward for Zong number <strong>' +
        esc(d.claim.zongNumber || "") + "</strong>. Status: <strong>" +
        (d.claim.status === "done" ? "Done — package sent" : "Pending") +
        "</strong>." +
        (d.claim.status === "done" ? "" :
          " Your package will be sent on <strong>" + nextRewardDateText() +
          "</strong> (2nd of the month).") + "</p>";
    } else if (progress >= 100) {
      html += '<p class="muted">You completed 100/100 tasks. Write your Zong ' +
        "number and claim your 50 GB package.</p>" +
        '<label class="field">Your Zong number' +
        '<input type="tel" id="internet-reward-number" inputmode="tel" ' +
        'placeholder="03XX-XXXXXXX" value="' + esc(S.internetRewardNumber) + '" /></label>' +
        '<button class="btn block" data-action="internet-reward-claim"' +
        (S.busy ? " disabled" : "") + ">Claim Zong 50 GB</button>";
    } else {
      html += '<p class="muted">' + remaining + " more approved task" +
        (remaining === 1 ? "" : "s") +
        " to go. The Claim option will appear here when you reach 100/100.</p>";
    }
    return html + "</section>";
  }
  function pageView() {
    const name = S.page && S.page.name;
    if (name === "profile") return pageHeadHtml("Profile") + profileView();
    if (name === "internet-reward") return pageHeadHtml("Internet Reward") + internetRewardView();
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
      mode, kind, templateId: "", taskId: "",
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
    d.description = ""; // Detail field removed — stored detail ignored
    d.category = taskCategory(src);
    const steps = taskSteps(src).map((s) => String(s));
    d.taskSteps = steps.length ? steps.slice(0, 10) : [""];
    const proofs = proofRequirements(src);
    d.proofs = proofs.length
      ? proofs.map((p) => ({ label: p.label, type: p.type, required: p.required !== false }))
      : [{ label: "Proof 1", type: "screenshot" }];
    d.workerCount = Math.min(10000,
      Math.max(1, workerCount(src) || d.workerCount));
    d.reward = kind === "admin" ? (Number(src.reward) || 0) : clampPosterReward(src.reward);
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
  function openEditJob(task) {
    S.draft = draftFromSource("edit-poster", "poster", task);
    S.draft.taskId = task.id;
    S.page = { name: "post-form" };
    render();
  }
  function formTitle() {
    const d = S.draft || {};
    if (d.mode === "template-create-poster" || d.mode === "template-create-admin") return "New Template";
    if (d.mode === "template-edit") return "Edit Template";
    if (d.mode === "repost-poster" || d.mode === "repost-admin") return "Repost Task";
    if (d.mode === "edit-poster") return "Edit Task";
    return d.kind === "admin" ? "Post a Task (Admin)" : "Post a Task";
  }
  const isTemplateMode = () => S.draft && S.draft.mode.indexOf("template-") === 0;
  const isEditMode = () => S.draft && S.draft.mode === "edit-poster";
  const FREE_FEE_TASKS = 10;
  const posterFeeFor = (postedCount) => (postedCount < FREE_FEE_TASKS ? 0 : 1);
  // Poster reward per worker: poster-chosen $0.10–$5.00. All hold math
  // in cents to avoid float errors. Commission pool per worker matches
  // server settlement: round2(reward * 0.1) per approval.
  const POSTER_REWARD_MIN_CENTS = 10;
  const POSTER_REWARD_MAX_CENTS = 500;
  const posterRewardCents = (value) => Math.round((Number(value) || 0) * 100);
  const clampPosterReward = (value) => {
    const cents = posterRewardCents(value);
    const clamped = Number.isFinite(cents) && cents > 0
      ? Math.min(POSTER_REWARD_MAX_CENTS, Math.max(POSTER_REWARD_MIN_CENTS, cents))
      : POSTER_REWARD_MIN_CENTS;
    return clamped / 100;
  };
  const posterCommissionCents = (rewardCents) => Math.round(rewardCents * 0.1);
  const posterHoldCents = (workers, rewardCents, fee) =>
    workers * rewardCents + Math.round((fee == null ? 1 : fee) * 100) +
    workers * posterCommissionCents(rewardCents);
  const posterHold = (workers, fee, reward) =>
    posterHoldCents(workers, posterRewardCents(clampPosterReward(reward == null ? 0.10 : reward)), fee) / 100;
  // Poster tasks already posted: counter on user doc (incremented in the
  // posting transaction, so deleting a task does not reset the free
  // quota). Counter absent (old accounts) => count existing own tasks.
  const posterPostedCount = () => {
    const c = Number((S.profile || {}).posterTasksPosted);
    if (Number.isInteger(c) && c >= 0) return c;
    return S.tasks.filter((t) => S.user && t.postedBy === S.user.uid).length;
  };
  const posterFee = () => posterFeeFor(posterPostedCount());
  const posterHoldBreakdown = (workers, fee, reward) => {
    const rewardCents = posterRewardCents(clampPosterReward(reward == null ? 0.10 : reward));
    return workers + " workers × " + money(rewardCents / 100) + " + " +
      money(fee) + " platform fee + " + workers + " × " +
      money(posterCommissionCents(rewardCents) / 100) + " commission";
  };
  // ---- Poster task edit: escrow adjustment (pure, cents) ----
  // Held = stored escrowHeld + commissionHold (server decrements both on
  // each approval; no-referrer commission returns to poster at approval,
  // so held covers exactly the remaining unapproved slots).
  function editEscrowCalc(approved, heldEscrowCents, heldCommissionCents, newWorkers, newRewardCents) {
    const remaining = Math.max(0, newWorkers - approved);
    const neededEscrowCents = remaining * newRewardCents;
    const neededCommissionCents = remaining * posterCommissionCents(newRewardCents);
    const heldCents = heldEscrowCents + heldCommissionCents;
    return {
      remaining, neededEscrowCents, neededCommissionCents, heldCents,
      deltaCents: neededEscrowCents + neededCommissionCents - heldCents,
    };
  }
  function editValidate(o) {
    if (!Number.isInteger(o.newWorkers) || o.newWorkers < 1 || o.newWorkers > 10000)
      return "Keep Workers needed between 1–10000.";
    if (o.newRewardCents < POSTER_REWARD_MIN_CENTS || o.newRewardCents > POSTER_REWARD_MAX_CENTS)
      return "Keep Workers will earn between $0.10–$5.00.";
    if (o.newWorkers < o.approved + o.pending)
      return "Workers cannot be less than " + (o.approved + o.pending) + " — that many are already approved/pending.";
    if (o.pending > 0 && o.newRewardCents !== o.oldRewardCents)
      return "There are Pending/Needs Revise submissions — approve/reject them first, then the reward can change. You can increase workers.";
    if (o.deltaCents > o.balanceCents)
      return "Low balance — this edit needs " + money(o.deltaCents / 100) +
        " more, your balance is " + money(o.balanceCents / 100) + ".";
    return null;
  }
  const pendingCountForTask = (taskId) =>
    S.posterSubmissions.filter((s) => s.taskId === taskId && isOutstandingStatus(s.status)).length;
  function editPreview() {
    const task = taskById(S.draft.taskId) || {};
    const approved = Math.max(0, Math.floor(approvedCount(task)) || 0);
    const workers = Number(S.draft.workerCount) || 0;
    const rewardCents = posterRewardCents(clampPosterReward(S.draft.reward));
    const moneyChanged = workers !== workerCount(task) ||
      rewardCents !== posterRewardCents(task.reward);
    const calc = editEscrowCalc(approved,
      Math.round((Number(task.escrowHeld) || 0) * 100),
      Math.round((Number(task.commissionHold) || 0) * 100), workers, rewardCents);
    const deltaCents = moneyChanged ? calc.deltaCents : 0;
    return { task, approved, pending: pendingCountForTask(S.draft.taskId), calc, deltaCents, moneyChanged };
  }
  const editDeltaText = (deltaCents) => deltaCents > 0
    ? money(deltaCents / 100) + " will be deducted from your balance"
    : deltaCents < 0 ? money(-deltaCents / 100) + " will be returned to your balance"
    : "No change to your balance";

  const posterFeeNote = () => {
    const posted = posterPostedCount();
    return posted < FREE_FEE_TASKS
      ? "No platform fee on the first 10 tasks — with this task, " +
        (FREE_FEE_TASKS - posted) + " free-fee task(s) remain."
      : "The first 10 free-fee tasks are done — now a $1 platform fee applies to every task.";
  };

  function postFormHtml() {
    const d = S.draft;
    if (!d) return '<div class="card empty">Form did not load.</div>';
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
    const fee = admin ? 0 : posterFee();
    const edit = !admin && isEditMode() ? editPreview() : null;
    const holdBox = edit
      ? '<div class="hold-box"><div class="row spread"><span>Escrow adjustment</span><strong id="hold-total">' +
        editDeltaText(edit.deltaCents) + "</strong></div>" +
        '<div class="small muted" id="hold-breakdown">Approved ' + edit.approved +
        " · Pending " + edit.pending + " · Remaining slots " + edit.calc.remaining +
        " · Currently held " + money(edit.calc.heldCents / 100) + "</div>" +
        '<div class="small muted">The platform fee will not be charged again on edit and will not be refunded. ' +
        "Money already paid to approved workers will not be returned.</div>" +
        (edit.pending > 0
          ? '<div class="small muted">There are Pending/Needs Revise submissions, so the reward cannot be changed yet — ' +
            "approve/reject them first. You can increase workers.</div>" : "") +
        '<div class="small muted">Current balance: ' + money((S.profile || {}).mainBalance) + "</div></div>"
      : admin
      ? '<div class="notice">Admin task — no hold, no platform fee. Reward approval par credit hoga.</div>'
      : '<div class="hold-box"><div class="row spread"><span>Total hold</span><strong id="hold-total">' +
        money(posterHold(workers, fee, d.reward)) + "</strong></div>" +
        '<div class="small muted" id="hold-breakdown">' + posterHoldBreakdown(workers, fee, d.reward) + "</div>" +
        (isTemplateMode() ? "" : '<div class="small muted">' + posterFeeNote() + "</div>") +
        '<div class="small muted">Current balance: ' + money((S.profile || {}).mainBalance) + "</div></div>";
    const submitLabel = isTemplateMode()
      ? (d.mode === "template-edit" ? "Save Template" : "Create Template")
      : isEditMode() ? "Save Changes"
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
        '<section class="sg-section">' + sgHead("Job title") +
          '<label class="field">Title<input type="text" data-draft="title" value="' + esc(d.title) + '" placeholder="Task title" /></label>' +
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
          '<label class="field">Workers needed<span class="hint">1–10000' +
            (edit ? ", at least " + (edit.approved + edit.pending) + " (approved+pending)" : "") + '</span>' +
            '<input type="number" data-draft="workerCount" min="' + (edit ? Math.max(1, edit.approved + edit.pending) : 1) +
            '" max="10000" step="1" inputmode="numeric" value="' + esc(d.workerCount) + '" /></label>' +
          '<label class="field">Workers will earn ($)<span class="hint">$0.10–$5.00 per worker' +
            (edit && edit.pending > 0 ? " — locked for now because of pending/needs-revise submissions" : "") + '</span>' +
            '<input type="number" data-draft="reward" min="0.10" max="5" step="0.01" inputmode="decimal" value="' + esc(d.reward) + '"' +
            (edit && edit.pending > 0 ? " disabled" : "") + ' /></label>' +
          '<label class="field">Max Pos/Freelancer<span class="hint">1–50</span>' +
            '<input type="number" data-draft="maxPos" min="1" max="50" step="1" inputmode="numeric" value="' + esc(d.maxPos) + '" /></label>' +
          '<label class="field">Auto-approve after (days)<span class="hint">1–7 days</span>' +
            '<input type="number" data-draft="autoApproveDays" min="1" max="7" step="1" inputmode="numeric" value="' + esc(d.autoApproveDays) + '" /></label>' +
          holdBox +
          (!isTemplateMode() && !isEditMode()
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
      '<section class="sg-section">' + sgHead("Job title") +
        '<label class="field">Title<input type="text" data-draft="title" value="' + esc(d.title) + '" placeholder="Task title" /></label>' +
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
        '<label class="field">Workers needed<span class="hint">1–10000</span>' +
          '<input type="number" data-draft="workerCount" min="1" max="10000" step="1" inputmode="numeric" value="' + esc(d.workerCount) + '" /></label>' +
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
    if (!title) throw new Error("Enter a title.");
    const workers = Number(d.workerCount);
    const maxW = 10000;
    if (!Number.isInteger(workers) || workers < 1 || workers > maxW)
      throw new Error("Keep Workers needed between 1–" + maxW + ".");
    const maxPos = admin ? 1 : Number(d.maxPos);
    if (!admin && (!Number.isInteger(maxPos) || maxPos < 1 || maxPos > 50))
      throw new Error("Keep Max Pos/Freelancer between 1–50.");
    const autoDays = Number(d.autoApproveDays);
    if (!Number.isInteger(autoDays) || autoDays < 1 || autoDays > 7)
      throw new Error("Keep Auto-approve between 1–7 days.");
    const rewardCents = posterRewardCents(d.reward);
    const reward = admin ? round2(d.reward) : rewardCents / 100;
    if (admin && (!(reward >= 0) || reward > 55))
      throw new Error("Reward $0–$55 ke darmiyan rakho.");
    if (!admin && (!Number.isFinite(Number(d.reward)) ||
        rewardCents < POSTER_REWARD_MIN_CENTS || rewardCents > POSTER_REWARD_MAX_CENTS))
      throw new Error("Keep Workers will earn between $0.10–$5.00.");
    const steps = d.taskSteps.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 10);
    const proofs = d.proofs.map((p, i) => ({
      label: String(p.label || "").trim() || ("Proof " + (i + 1)),
      type: p.type === "text" ? "text" : "screenshot",
      required: p.required !== false,
    }));
    if (!proofs.length) throw new Error("Keep at least one required proof.");
    return {
      title, description: "", // Detail field removed; keep field empty for backward compat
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
      if (isEditMode()) {
        const taskId = d.taskId;
        const [taskSnap, subSnap] = await Promise.all([
          db.collection("tasks").doc(taskId).get(),
          db.collection("task_submissions").where("taskId", "==", taskId).get(),
        ]);
        if (!taskSnap.exists) throw new Error("Job not found.");
        const before = taskSnap.data();
        if (before.postedBy !== S.user.uid) throw new Error("This job is not yours.");
        const pending = docsOf(subSnap).filter((s) => isOutstandingStatus(s.status)).length;
        const approved = Math.max(0, Math.floor(Number(before.approvedCount)) || 0);
        const oldWorkers = workerCount(before);
        if (!isLiveTask(before) || (oldWorkers > 0 && approved >= oldWorkers))
          throw new Error("The reward/workers of a closed/finished task cannot be edited.");
        const newRewardCents = posterRewardCents(f.reward);
        const oldRewardCents = posterRewardCents(before.reward);
        const moneyChanged = f.workerCount !== oldWorkers || newRewardCents !== oldRewardCents;
        const hasEscrow = typeof before.escrowHeld === "number" &&
          typeof before.commissionHold === "number";
        if (moneyChanged && !hasEscrow)
          throw new Error("This old task has no escrow record — its reward/workers cannot be edited, but you can edit the title.");
        const expectEscrowCents = Math.round((Number(before.escrowHeld) || 0) * 100);
        const expectCommissionCents = Math.round((Number(before.commissionHold) || 0) * 100);
        let deltaCents = 0;
        await db.runTransaction(async (tx) => {
          const taskRef = db.collection("tasks").doc(taskId);
          const userRef = db.collection("users").doc(S.user.uid);
          const tSnap = await tx.get(taskRef);
          const uSnap = await tx.get(userRef);
          if (!tSnap.exists) throw new Error("Job not found.");
          if (!uSnap.exists) throw new Error("Profile not found.");
          const t = tSnap.data();
          if (t.postedBy !== S.user.uid) throw new Error("This job is not yours.");
          const txApproved = Math.max(0, Math.floor(Number(t.approvedCount)) || 0);
          const txEscrowCents = Math.round((Number(t.escrowHeld) || 0) * 100);
          const txCommissionCents = Math.round((Number(t.commissionHold) || 0) * 100);
          if (txApproved !== approved || txEscrowCents !== expectEscrowCents ||
              txCommissionCents !== expectCommissionCents ||
              workerCount(t) !== oldWorkers || posterRewardCents(t.reward) !== oldRewardCents ||
              !isLiveTask(t))
            throw new Error("The task was just updated — refresh the page and try again.");
          const calc = editEscrowCalc(txApproved, txEscrowCents, txCommissionCents,
            f.workerCount, newRewardCents);
          deltaCents = moneyChanged ? calc.deltaCents : 0;
          const balanceCents = Math.round((Number(uSnap.data().mainBalance) || 0) * 100);
          const err = editValidate({
            newWorkers: f.workerCount, newRewardCents, oldRewardCents,
            approved: txApproved, pending, deltaCents, balanceCents,
          });
          if (err) throw new Error(err);
          if (deltaCents !== 0) {
            tx.update(userRef, {
              mainBalance: (balanceCents - deltaCents) / 100, updatedAt: TS(),
            });
          }
          const taskUpdate = { ...f, description: t.description || "", updatedAt: TS() };
          if (moneyChanged) {
            taskUpdate.escrowHeld = calc.neededEscrowCents / 100;
            taskUpdate.commissionHold = calc.neededCommissionCents / 100;
            if (calc.remaining === 0) taskUpdate.status = "finished";
          }
          tx.update(taskRef, taskUpdate);
        });
        toast("Task updated — " + editDeltaText(deltaCents) + ".");
        S.draft = null;
        await loadAll();
        openMyJobsSilent("poster");
      } else if (isTemplateMode()) {
        if (d.mode === "template-edit" && d.templateId) {
          await db.collection("job_templates").doc(d.templateId).update({ ...templateDoc(f, d.kind), updatedAt: TS() });
          toast("Template saved.");
        } else {
          await db.collection("job_templates").add({ ...templateDoc(f, d.kind), createdAt: TS(), updatedAt: TS() });
          toast("Template created.");
        }
        S.templatesContext = d.kind;
        S.draft = null;
        await loadAll();
        S.page = { name: "templates" };
        if (S.tab === "admin") S.adminSection = "templates";
      } else if (d.kind === "admin") {
        if (!isAdminUser()) throw new Error("Sirf admin admin-task post kar sakta hai.");
        const adminTaskRef = await db.collection("tasks").add({
          ...f, postedBy: "", createdByAdmin: S.user.uid, status: "active",
          escrowHeld: 0, commissionHold: 0, platformFee: 0, approvedCount: 0,
          createdAt: TS(), updatedAt: TS(),
        });
        if (d.saveTemplate) {
          await db.collection("job_templates").add({ ...templateDoc(f, "admin"), createdAt: TS(), updatedAt: TS() });
        }
        await notifyFollowersAfterPost(adminTaskRef.id);
        toast("Admin task post ho gaya.");
        S.draft = null;
        await loadAll();
        S.tab = "admin"; openMyJobsSilent("admin");
      } else {
        const taskRef = db.collection("tasks").doc();
        const tplRef = d.saveTemplate ? db.collection("job_templates").doc() : null;
        // Fee decision is recomputed inside the transaction from the
        // live counter (never stale UI). Counter absent => seed it from
        // existing own tasks count, queried before the transaction.
        let seedCount = null;
        if (!Number.isInteger(Number((S.profile || {}).posterTasksPosted))) {
          const ownSnap = await db.collection("tasks").where("postedBy", "==", S.user.uid).get();
          seedCount = ownSnap.size;
        }
        let hold = 0, chargedFee = 1;
        await db.runTransaction(async (tx) => {
          const userRef = db.collection("users").doc(S.user.uid);
          const snap = await tx.get(userRef);
          if (!snap.exists) throw new Error("Profile not found.");
          const data = snap.data();
          const posted = Number.isInteger(Number(data.posterTasksPosted)) && Number(data.posterTasksPosted) >= 0
            ? Number(data.posterTasksPosted) : (seedCount || 0);
          chargedFee = posterFeeFor(posted);
          hold = posterHold(f.workerCount, chargedFee, f.reward);
          const balance = Number(data.mainBalance) || 0;
          if (balance < hold) {
            throw new Error("Low balance — this task needs a hold of " + money(hold) +
              ", your balance is " + money(balance) + ". Please deposit first.");
          }
          tx.update(userRef, {
            mainBalance: round2(balance - hold),
            posterTasksPosted: posted + 1, updatedAt: TS(),
          });
          tx.set(taskRef, {
            ...f, postedBy: S.user.uid, status: "active",
            escrowHeld: (f.workerCount * posterRewardCents(f.reward)) / 100,
            commissionHold: (f.workerCount * posterCommissionCents(posterRewardCents(f.reward))) / 100,
            platformFee: chargedFee, approvedCount: 0, createdAt: TS(), updatedAt: TS(),
          });
          if (tplRef) tx.set(tplRef, { ...templateDoc(f, "poster"), createdAt: TS(), updatedAt: TS() });
        });
        await notifyFollowersAfterPost(taskRef.id);
        toast("Task posted — " + money(hold) + " held" +
          (chargedFee === 0 ? " (no platform fee, it is one of the first 10 tasks)." : "."));
        S.draft = null;
        await loadAll();
        openMyJobsSilent("poster");
      }
    } catch (err) {
      toast((err && err.message) || "Could not save.");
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
    if (!list.length) return '<div class="card empty">No job matched.</div>';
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
        (kind === "admin" && t.postedByEmployeeUid ? '<span class="badge">Employee posted</span>' : "") +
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
          S.posterSubmissions.filter((s) => isOutstandingStatus(s.status)).length + " pending/revise)</button>"
        : "") +
      chipsHtml("job-status", [
        ["all", "All Jobs", gc.all], ["running", "Running", gc.running],
        ["finished", "Finished", gc.finished], ["closed", "Closed early/Hidden", gc.closed],
      ], S.jobStatusFilter) +
      categoryChipsHtml("job-category", base, S.jobCategoryFilter) +
      '<div class="row"><input type="search" id="job-search" placeholder="Search job title" value="' +
        esc(S.jobSearch) + '" style="flex:1" />' +
      '<select id="job-sort" style="width:auto"><option value="newest"' +
        (S.jobSort === "newest" ? " selected" : "") + '>Newest</option><option value="updated"' +
        (S.jobSort === "updated" ? " selected" : "") + ">Last updated</option></select></div>" +
      '<div class="list" id="jobs-list">' + jobsListHtml(kind) + "</div></section>";
  }

  async function saveTemplateFromJob(task, kind) {
    const f = {
      title: task.title || "", description: "",
      category: taskCategory(task), taskSteps: taskSteps(task),
      proofs: proofRequirements(task).map((p) => ({ label: p.label, type: p.type, required: true })),
      workerCount: Math.min(10000,
        Math.max(1, workerCount(task) || (kind === "admin" ? 1 : 25))),
      reward: kind === "admin" ? (Number(task.reward) || 0) : clampPosterReward(task.reward),
      maxPos: kind === "admin" ? 1 : (Number(task.maxPos) || 1),
      autoApproveDays: Number(task.autoApproveDays) || 7,
    };
    await db.collection("job_templates").add({
      ...templateDoc(f, kind), createdAt: TS(), updatedAt: TS(),
    });
    toast("Template saved.");
    await loadAll(); render();
  }

  async function closeOrDeleteJob(taskId, isDelete) {
    const task = taskById(taskId);
    if (!task || S.busy) return;
    const isPoster = task.postedBy === S.user.uid;
    const isAdminTask = !task.postedBy;
    if (!isPoster && !(isAdminTask && isAdminUser())) return toast("This job is not yours.");
    S.busy = true; render();
    try {
      const pendSnap = await db.collection("task_submissions").where("taskId", "==", taskId).get();
      const pending = docsOf(pendSnap).filter((s) => isOutstandingStatus(s.status));
      let refund = 0;
      await db.runTransaction(async (tx) => {
        const taskRef = db.collection("tasks").doc(taskId);
        const tSnap = await tx.get(taskRef);
        if (!tSnap.exists) throw new Error("Job not found.");
        const t = tSnap.data();
        if (isPoster) {
          refund = round2((Number(t.escrowHeld) || 0) + (Number(t.commissionHold) || 0));
          if (refund > 0) {
            const userRef = db.collection("users").doc(S.user.uid);
            const uSnap = await tx.get(userRef);
            if (!uSnap.exists) throw new Error("Profile not found.");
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
            message: '"' + (task.title || "Task") + '" has closed, so your submission was rejected.',
            read: false, createdAt: TS(),
          });
        });
        await batch.commit();
      }
      toast(isDelete
        ? "Job deleted" + (refund > 0 ? " — " + money(refund) + " refunded." : ".")
        : "Job closed" + (refund > 0 ? " — " + money(refund) + " refunded." : "."));
      await loadAll();
    } catch (err) {
      toast((err && err.message) || "Could not update the job.");
    } finally { S.busy = false; render(); }
  }

  function editJobSheetHtml() {
    const task = taskById(S.sheet.id) || {};
    return "<h2>Edit job</h2>" +
      '<p class="muted small">Only the title will change — time, reward and escrow will stay the same.</p>' +
      '<label class="field">Title<input type="text" id="edit-job-title" value="' + esc(task.title || "") + '" /></label>' +
      '<div class="row" style="margin-top:16px"><button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn" data-action="save-edit-job" data-id="' + esc(S.sheet.id) + '" style="flex:1" ' +
      (S.busy ? "disabled" : "") + ">SAVE</button></div>";
  }
  function confirmSheetHtml() {
    return "<h2>" + esc(S.sheet.title) + "</h2><p class=\"muted\">" + esc(S.sheet.message) + "</p>" +
      '<div class="row" style="margin-top:16px"><button class="btn ghost" data-action="close-sheet" style="flex:1">CANCEL</button>' +
      '<button class="btn ' + esc(S.sheet.confirmClass || "danger-btn") + '" data-action="confirm-yes" style="flex:1" ' +
      (S.busy ? "disabled" : "") + ">" + esc(S.sheet.confirmLabel || "Confirm") + "</button></div>";
  }

  // ---------------------------------------------------------- poster review
  function posterReviewHtml() {
    const list = S.posterSubmissions;
    const shown = filterByStatus(list, S.posterReviewFilter);
    const cards = shown.map((s) =>
      '<article class="card"><div class="row spread"><strong>' + esc(submissionTaskTitle(s)) + "</strong>" +
      submissionPill(s.status) + "</div>" +
      '<div class="small">' + esc(personLabel(s.uid, s)) + "</div>" +
      '<div class="small muted">' + esc(fmtDate(s.createdAt)) +
      (s.reward != null ? " · " + money(s.reward) : "") + "</div>" +
      reviseReasonHtml(s) + proofMediaHtml(s) +
      submissionReviewButtonsHtml("poster", "", s) + "</article>").join("");
    return '<section class="list">' + reviewChipsHtml("poster-review", list, S.posterReviewFilter, true) +
      (cards || '<div class="card empty">No submissions in this filter.</div>') + "</section>";
  }
  async function posterDecide(id, decision, reason) {
    if (S.busy) return;
    S.busy = true; render();
    try {
      const r = await apiPost("/api/poster-settle", { submissionId: id, decision, reason: reason || "" });
      if (decision === "revise") S.sheet = null;
      toast(decision === "revise"
        ? "Needs Revise sent — the worker was notified with the reason."
        : decision === "approve"
        ? "Approved — worker received " + money(r.workerReward) +
          (Number(r.commission) > 0 ? ", commission " + money(r.commission) : "") +
          (r.taskClosed ? ". The task is complete/closed." : ".")
        : "Submission rejected — the slot is now free.");
      await loadAll();
    } catch (err) {
      apiErrorToast(err, "Could not complete the review.", true);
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
      return '<div class="card empty">No templates yet — create one here with "+ NEW TEMPLATE", ' +
        'tick "Also save this job as a template" when posting a task, or use "Save as Template" from a job menu.</div>';
    }
    return list.map((t) => {
      const kind = t.kind === "admin" ? "admin" : "poster";
      const blocked = kind === "admin" && !isAdminUser();
      return '<article class="card"><div class="row spread"><strong>' + esc(t.title || "Template") + "</strong>" +
        '<span class="badge">' + (kind === "admin" ? "Admin" : "Poster") + "</span></div>" +
        '<div class="row wrap" style="margin-top:6px"><span class="badge">' + categoryLabel(taskCategory(t)) + "</span>" +
        '<span class="small muted">' + (workerCount(t) || "—") + " workers · " + money(t.reward) + " each</span>" +
        '<span class="small muted">Updated ' + esc(fmtDate(t.updatedAt || t.createdAt)) + "</span></div>" +
        (blocked ? '<p class="small muted">Only an admin can use an admin template.</p>' : "") +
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
      '<div class="row"><input type="search" id="template-search" placeholder="Search templates" value="' +
        esc(S.templateSearch) + '" style="flex:1" />' +
      '<label class="small muted">Sort by <select id="template-sort" style="width:auto">' +
        '<option value="updated"' + (S.templateSort === "updated" ? " selected" : "") + ">Last updated</option>" +
        '<option value="newest"' + (S.templateSort === "newest" ? " selected" : "") + ">Newest</option>" +
        '<option value="title"' + (S.templateSort === "title" ? " selected" : "") + ">Title</option></select></label></div>" +
      '<div class="list" id="templates-list">' + templatesListHtml() + "</div></section>";
  }

  // ------------------------------------- employee: admin templates (read-only)
  async function loadAdminTemplates() {
    if (!S.user) return;
    const uid = S.user.uid;
    try {
      const data = await apiGet("/api/employee/admin-templates");
      if (!stillMe(uid)) return;
      S.adminTemplates.list = data.templates || [];
      S.adminTemplates.error = "";
    } catch (err) {
      S.adminTemplates.list = [];
      S.adminTemplates.error = err && err.status === 503
        ? "Templates abhi available nahi — server par service account set honay ke baad chalen ge."
        : "Templates load nahi ho sakay — refresh karke dobara try karo.";
    }
    S.adminTemplates.loaded = true;
  }
  async function loadReferralList() {
    if (!S.user || !isStaffUser()) return;
    const uid = S.user.uid;
    try {
      const data = await apiGet("/api/referral-list");
      if (!stillMe(uid)) return;
      S.referralList.items = data.items || [];
      S.referralList.error = "";
    } catch (err) {
      S.referralList.items = [];
      S.referralList.error = err && err.status === 503
        ? "Referral list abhi available nahi — server par service account set honay ke baad chalega."
        : "Referral list load nahi ho saki — refresh karke dobara try karo.";
    }
    S.referralList.loaded = true;
  }
  function referralListHtml() {
    const head = '<section class="card"><h2 style="margin-top:0">Referral list</h2>' +
      '<p class="muted small">' + (isAdminUser()
        ? "Third-party app (maslan HiFami) ki referral list ka screenshot roz upload karo — employee yahi dekh kar task proofs check karega. Apna password kisi ko mat do."
        : "Admin ne jo referral list screenshot upload kiya hai, woh yahan dikhega. Proof wale username ko is list mein mila kar Approve / Needs Revise / Reject karo.") +
      "</p>" +
      (isAdminUser()
        ? '<label class="field">Title (optional)<input type="text" id="ref-list-title" maxlength="120" placeholder="Maslan: HiFami 17 Dec" /></label>' +
          '<label class="field">Screenshot<input type="file" id="ref-list-file" accept="image/*" /></label>' +
          '<p class="hint">Screenshot auto-compress ho jayega. Sirf admin upload kar sakta hai, employee sirf dekhega.</p>' +
          '<button class="btn block" data-action="referral-list-upload" ' + (S.busy ? "disabled" : "") + ">Upload screenshot</button>"
        : "") +
      "</section>";
    if (!S.referralList.loaded) return head + '<div class="card empty">Referral list load ho rahi hai…</div>';
    if (S.referralList.error) return head + '<div class="card empty">' + esc(S.referralList.error) + "</div>";
    if (!S.referralList.items.length) {
      return head + '<div class="card empty">Abhi koi referral list screenshot nahi hai.</div>';
    }
    const cards = S.referralList.items.map((x) =>
      '<section class="card">' +
        '<div class="row spread"><strong>' + esc(x.title || "Referral list") + "</strong>" +
        '<span class="muted small">' + esc(fmtDate(x.createdAt)) + "</span></div>" +
        '<img class="thumb" alt="Referral list screenshot" data-action="referral-list-view" data-id="' + esc(x.id) +
        '" style="cursor:pointer" src="' + esc(x.imageUrl) + '" />' +
        '<p class="hint">Screenshot par tap karo, bara nazar aayega.</p>' +
        (isAdminUser() && x.canDelete
          ? '<button class="btn ghost" data-action="referral-list-delete" data-id="' + esc(x.id) + '">Delete</button>'
          : "") +
      "</section>").join("");
    return head + '<div class="list">' + cards + "</div>";
  }
  function referralImageSheetHtml() {
    const x = S.referralList.items.find((i) => i.id === (S.sheet && S.sheet.id));
    if (!x) return "";
    return '<h2 style="margin-top:0">' + esc(x.title || "Referral list") + "</h2>" +
      '<p class="muted small">' + esc(fmtDate(x.createdAt)) + "</p>" +
      '<img class="thumb" alt="Referral list screenshot" src="' + esc(x.imageUrl) + '" />' +
      '<button class="btn block" data-action="close-sheet" style="margin-top:16px">Band karo</button>';
  }
  async function uploadReferralScreenshot() {
    if (S.busy || !isAdminUser()) return;
    const fileEl = document.getElementById("ref-list-file");
    const file = fileEl && fileEl.files && fileEl.files[0];
    if (!file) return toast("Pehle screenshot choose karo.");
    const title = ((document.getElementById("ref-list-title") || {}).value || "").trim();
    S.busy = true; render();
    try {
      const imageUrl = await fileToDataUrl(file);
      await apiPost("/api/referral-list/upload", { title, imageUrl });
      toast("Referral list screenshot upload ho gaya.");
      S.referralList.loaded = false;
      await loadReferralList();
    } catch (err) { toast((err && err.message) || "Upload nahi ho saka."); }
    finally { S.busy = false; render(); }
  }


  // Admin-only job reports (Report Job button on the task page).
  async function loadAdminReports() {
    if (!S.user || !isAdminUser()) return;
    try {
      const data = await apiGet("/api/admin/reports");
      S.adminReports.items = data.reports || [];
      S.adminReports.error = "";
    } catch (err) {
      S.adminReports.items = [];
      S.adminReports.error = err && err.status === 503
        ? "Reports abhi available nahi — server par service account set honay ke baad chalen ge."
        : "Reports load nahi ho sakin — refresh karke dobara try karo.";
    }
    S.adminReports.loaded = true;
  }
  function adminReportsHtml() {
    const head = '<section class="card"><h2 style="margin-top:0">Reports</h2>' +
      '<p class="muted small">Users ne jo jobs report ki hain woh yahan dikhti hain. ' +
      "Check karke Resolve kar do, ya report delete kar do. Ye section sirf admin ke liye hai.</p></section>";
    if (!S.adminReports.loaded) return head + '<div class="card empty">Reports load ho rahi hain…</div>';
    if (S.adminReports.error) return head + '<div class="card empty">' + esc(S.adminReports.error) + "</div>";
    if (!S.adminReports.items.length) {
      return head + '<div class="card empty">Abhi koi report nahi hai.</div>';
    }
    const cards = S.adminReports.items.map((r) =>
      '<article class="card"><div class="row spread"><strong>' + esc(r.taskTitle || "Task") + "</strong>" +
      '<span class="pill ' + (r.status === "resolved" ? "approved" : "pending") + '">' +
      (r.status === "resolved" ? "Resolved" : "Open") + "</span></div>" +
      '<div class="small muted">Poster: ' + esc(r.posterName || "—") +
      " · Report karne wala: " + esc(r.reporterName || "—") +
      " · " + esc(fmtDate(r.createdAt)) + "</div>" +
      '<p class="small" style="margin:8px 0 0">' + esc(r.reason || "") + "</p>" +
      '<div class="job-actions">' +
      (r.status !== "resolved"
        ? '<button class="btn small-btn" data-action="report-resolve" data-id="' + esc(r.id) + '"' +
          (S.busy ? " disabled" : "") + ">Resolve</button>"
        : "") +
      '<button class="btn ghost small-btn" data-action="report-delete" data-id="' + esc(r.id) + '"' +
      (S.busy ? " disabled" : "") + ">Delete</button>" +
      "</div></article>").join("");
    return head + '<section class="list">' + cards + "</section>";
  }
  async function adminReportAction(id, action) {
    if (S.busy) return;
    S.busy = true; render();
    try {
      await apiPost("/api/admin/reports/resolve", { id, action });
      toast(action === "delete" ? "Report delete ho gayi." : "Report resolve ho gayi.");
      await loadAdminReports();
    } catch (err) { toast((err && err.message) || "Report update nahi ho saki."); }
    finally { S.busy = false; render(); }
  }

  // Admin-only Internet Reward claims (Zong 50 GB). Employee never sees
  // this section; the server also refuses non-admin callers.
  async function loadAdminInternetClaims() {
    if (!S.user || !isAdminUser()) return;
    try {
      const data = await apiGet("/api/admin/internet-reward-claims");
      S.adminInternetClaims.items = data.claims || [];
      S.adminInternetClaims.error = "";
    } catch (err) {
      S.adminInternetClaims.items = [];
      S.adminInternetClaims.error = err && err.status === 503
        ? "Internet Reward claims abhi available nahi — server par service account set honay ke baad chalen ge."
        : "Claims load nahi ho sakay — refresh karke dobara try karo.";
    }
    S.adminInternetClaims.loaded = true;
  }
  function adminInternetClaimsHtml() {
    const head = '<section class="card"><h2 style="margin-top:0">Internet Reward claims</h2>' +
      '<p class="muted small">Jis user ne is month 100 task complete karke Zong 50 GB claim kiya, ' +
      "woh yahan dikhta hai. <strong>Package har month ki 2 tareekh ko bhejna hai</strong> " +
      "(agli date: " + nextRewardDateText() + "). Package us ke Zong number par bhej kar " +
      "Done mark kar do. Ye section sirf admin ke liye hai.</p></section>";
    if (!S.adminInternetClaims.loaded) return head + '<div class="card empty">Claims load ho rahay hain…</div>';
    if (S.adminInternetClaims.error) return head + '<div class="card empty">' + esc(S.adminInternetClaims.error) + "</div>";
    if (!S.adminInternetClaims.items.length) {
      return head + '<div class="card empty">Abhi koi Internet Reward claim nahi hai.</div>';
    }
    const cards = S.adminInternetClaims.items.map((c) =>
      '<article class="card"><div class="row spread"><strong>' + esc(c.name || "User") + "</strong>" +
      '<span class="pill ' + (c.status === "done" ? "approved" : "pending") + '">' +
      (c.status === "done" ? "Done" : "Pending") + "</span></div>" +
      '<div class="small muted">' + esc(c.email || "—") + " · " + esc(fmtDate(c.createdAt)) +
      (c.monthKey ? " · Month: " + esc(c.monthKey) : "") + "</div>" +
      '<p class="small" style="margin:8px 0 0">Zong number: <strong>' + esc(c.zongNumber || "—") + "</strong></p>" +
      (c.status !== "done"
        ? '<div class="job-actions"><button class="btn small-btn" data-action="internet-claim-done" data-id="' +
          esc(c.id) + '"' + (S.busy ? " disabled" : "") + ">Package bhej diya — Done</button></div>"
        : "") +
      "</article>").join("");
    return head + '<section class="list">' + cards + "</section>";
  }
  async function adminInternetClaimDone(id) {
    if (S.busy) return;
    S.busy = true; render();
    try {
      await apiPost("/api/admin/internet-reward-claims/done", { id });
      toast("Claim Done mark ho gaya.");
      await loadAdminInternetClaims();
    } catch (err) { toast((err && err.message) || "Claim update nahi ho saka."); }
    finally { S.busy = false; render(); }
  }

  function employeeTemplatesHtml() {
    const head = '<section class="card"><h2 style="margin-top:0">Admin Templates</h2>' +
      '<p class="muted small">Ye Admin ke templates hain — sirf dekh sakte ho, edit nahi. ' +
      '"Post task" dabane par task bilkul template jaisa post ho jayega, kuch change nahi hoga. ' +
      "Post karne ke liye balance nahi chahiye — payment Admin balance se hogi.</p></section>";
    if (!S.adminTemplates.loaded) return head + '<div class="card empty">Templates load ho rahay hain…</div>';
    if (S.adminTemplates.error) return head + '<div class="card empty">' + esc(S.adminTemplates.error) + "</div>";
    if (!S.adminTemplates.list.length) {
      return head + '<div class="card empty">Abhi Admin ka koi template nahi hai. ' +
        "Admin Templates mein template banaye to yahan nazar aayega.</div>";
    }
    const cards = S.adminTemplates.list.map((t) =>
      '<article class="card"><div class="row spread"><strong>' + esc(t.title || "Template") + "</strong>" +
      '<span class="badge">Admin</span></div>' +
      '<div class="row wrap" style="margin-top:6px"><span class="badge">' + categoryLabel(taskCategory(t)) + "</span>" +
      '<span class="small muted">' + money(t.reward) + " × " + (workerCount(t) || "—") + " workers</span>" +
      '<span class="small muted">Auto-approve ' + (Number(t.autoApproveDays) || 7) + " days</span></div>" +
      (t.description ? '<p class="small muted">' + esc(t.description) + "</p>" : "") +
      '<div class="job-actions">' +
        '<button class="btn small-btn" data-action="employee-post-template" data-id="' + esc(t.id) + '"' +
        (S.busy ? " disabled" : "") + ">Post task</button>" +
      "</div></article>").join("");
    return head + '<section class="list">' + cards + "</section>";
  }
  async function postFromAdminTemplate(templateId) {
    if (S.busy) return;
    S.busy = true; render();
    try {
      const r = await apiPost("/api/employee/post-template", { templateId });
      toast('Task post ho gaya: "' + (r.title || "Task") + '" (' +
        money(r.reward) + " × " + r.workerCount + " workers).");
      S.employeeSection = "review";
      await loadAll();
    } catch (err) {
      apiErrorToast(err, "Task post nahi ho saka.");
    } finally { S.busy = false; render(); }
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
    const buttons = kind === "submission"
      ? submissionReviewButtonsHtml("staff", kind, item)
      : normStatus(item) === "pending"
        ? '<div class="row" style="margin-top:12px">' +
          '<button class="btn ghost" data-action="staff-decide" data-kind="' + kind + '" data-id="' + esc(item.id) + '" data-decision="reject" style="flex:1" ' + (S.busy ? "disabled" : "") + ">Reject</button>" +
          '<button class="btn success-btn" data-action="staff-decide" data-kind="' + kind + '" data-id="' + esc(item.id) + '" data-decision="approve" style="flex:1" ' + (S.busy ? "disabled" : "") + ">Approve</button></div>"
        : "";
    return '<article class="card"><div class="row spread"><strong>' + esc(head) + "</strong>" +
      (kind === "submission" ? submissionPill(item.status) : statusPill(item.status)) +
      '</div><div class="small muted">' + esc(meta) + "</div>" +
      (kind === "submission" ? reviseReasonHtml(item) : "") +
      proofMediaHtml(item) + buttons + "</article>";
  }
  function staffQueueHtml(title, kind, list, filter) {
    const shown = filterByStatus(list, filter);
    return '<section><h2 style="margin:0 0 10px">' + esc(title) + "</h2>" +
      reviewChipsHtml("staff-" + kind, list, filter, kind === "submission") +
      '<div class="list" style="margin-top:10px">' +
      (shown.length ? shown.map((x) => staffCardHtml(kind, x)).join("")
        : '<div class="card empty">Is filter mein kuch nahi.</div>') + "</div></section>";
  }
  function reviewQueuesHtml() {
    // Employee: sirf task submissions. Deposits/Withdrawals sirf Admin.
    let html = staffQueueHtml("Task submissions (admin tasks)", "submission", adminTaskSubmissions(), S.staffSubFilter);
    if (isAdminUser()) {
      html += staffQueueHtml("Deposits", "deposit", S.staff.deposits, S.staffDepFilter) +
        staffQueueHtml("Withdrawals", "withdrawal", S.staff.withdraws, S.staffWdFilter);
    }
    return html;
  }
  async function staffDecide(kind, id, decision, reason) {
    if (S.busy) return;
    if (kind !== "submission" && !isAdminUser()) {
      return toast("Deposit/withdrawal review sirf Admin kar sakta hai.");
    }
    S.busy = true; render();
    try {
      await apiPost("/api/staff-review", { kind, id, decision, reason: reason || "" });
      if (decision === "revise") S.sheet = null;
      toast(decision === "revise"
        ? "Needs Revise bhej diya — worker ko wajah ke saath notification gayi."
        : (decision === "approve" ? "Approved" : "Rejected") + " — " + kind + ".");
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
      submissionPill(s.status) + "</div>" +
      '<div class="small">' + esc(personLabel(s.uid, s)) + "</div>" +
      '<div class="small muted">' + esc(fmtDate(s.createdAt)) +
      (s.reward != null ? " · " + money(s.reward) : "") + "</div>" +
      reviseReasonHtml(s) + proofMediaHtml(s) + "</article>").join("");
    return '<section class="list"><h2 style="margin:0">All submissions / Proofs</h2>' +
      reviewChipsHtml("all-subs", list, S.allSubsFilter, true) +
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
        "The admin adjusted your balance by " + (amount > 0 ? "+" : "") + money(amount) +
        ". New balance " + money(newBalance) + "." + (note ? " Note: " + note : ""));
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
        u.isEmployee ? "Your employee role has been removed."
          : "You can now see the review queues in the Admin tab.");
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
      '<label class="field">USDT receiving address<span class="hint">Users is address par USDT (BEP20) bhejenge (deposit). Khaali = USDT deposit band. Note: ab sirf BEP20 chalta hai, TRC20 band hai.</span>' +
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
  function savedAccountsHtml() {
    if (!savedAccounts.length) return "";
    return '<div class="auth-divider"><span>Saved accounts</span></div>' +
      savedAccounts.map((a) =>
        '<button class="btn block saved-acct" type="button" data-action="switch-account" data-slot="' +
        esc(a.slot) + '"><span class="acct-main"><span>' + esc(a.name || a.email) +
        '</span><span class="acct-email">' + esc(a.email) + "</span></span>" +
        (S.user && a.uid === S.user.uid ? '<span class="tick">✓</span>' : "") +
        "</button>").join("");
  }

  function authView() {
    const mode = S.authMode;
    const title = S.addingAccount
      ? (S.reauthEmail ? "Switch account" : "Add account")
      : mode === "signup" ? "Sign up" : mode === "forgot" ? "Forgot password" : "Login";
    return '<div class="auth-wrap">' +
      '<div class="auth-logo"><div class="mark">🌱</div><h1>Go Earn Vehari</h1>' +
      '<p class="muted small">Do tasks, earn money</p></div>' +
      '<section class="card"><h2>' + title + "</h2>" +
      (S.addingAccount && !S.reauthEmail
        ? '<p class="muted small">Log in with another account — your current account stays logged in on this device.</p>'
        : "") +
      (S.error ? '<div class="error">' + esc(S.error) + "</div>" : "") +
      (S.notice ? '<div class="notice">' + esc(S.notice) + "</div>" : "") +
      '<form id="auth-form">' +
      (mode === "signup"
        ? '<label class="field">Name<input type="text" id="auth-name" autocomplete="name" required value="' + esc(S.lastName || "") + '" /></label>'
        : "") +
      '<label class="field">Email<input type="email" id="auth-email" autocomplete="email" required value="' + esc(S.lastEmail || "") + '"' +
      (S.reauthEmail ? " readonly" : "") + " /></label>" +
      (mode !== "forgot"
        ? '<label class="field">Password<input type="password" id="auth-password" autocomplete="' +
          (mode === "signup" ? "new-password" : "current-password") + '" required /></label>'
        : "") +
      (mode === "signup"
        ? '<label class="field">Referral code (optional)<input type="text" id="auth-ref" value="' +
          esc(refFromUrl()) + '" /></label>'
        : "") +
      '<button class="btn block" type="submit" ' + (S.authBusy ? "disabled" : "") + ">" +
        (S.authBusy ? "Please wait…" :
          mode === "signup" ? "Sign up" : mode === "forgot" ? "Send reset email" : "Login") + "</button>" +
      "</form>" +
      (mode !== "forgot"
        ? '<div class="auth-divider"><span>or</span></div>' +
          '<button class="btn block google-btn" type="button" data-action="google-signin" ' +
          (S.authBusy ? "disabled" : "") + ">" +
          '<svg class="g-mark" viewBox="0 0 48 48" aria-hidden="true">' +
          '<path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/>' +
          '<path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/>' +
          '<path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/>' +
          '<path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/>' +
          "</svg>Continue with Google</button>" +
          (mode === "signup"
            ? '<p class="muted small" style="text-align:center;margin:8px 0 0">Have a referral code? Enter it above before continuing with Google.</p>'
            : "")
        : "") +
      (S.reauthEmail
        ? ""
        : '<div class="row spread" style="margin-top:14px">' +
          (mode !== "login" ? '<button class="link" data-action="auth-mode" data-mode="login">Login</button>' : "<span></span>") +
          (mode !== "signup" ? '<button class="link" data-action="auth-mode" data-mode="signup">Sign up</button>' : "") +
          (mode !== "forgot" ? '<button class="link" data-action="auth-mode" data-mode="forgot">Forgot password</button>' : "") +
          "</div>") +
      (S.addingAccount
        ? '<button class="btn block" type="button" data-action="cancel-add-account" style="margin-top:12px">Cancel</button>'
        : savedAccountsHtml()) +
      "</section></div>";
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
        '<button data-action="open-profile">👤 Profile</button>' +
        '<button data-action="open-internet-reward">📶 Internet Reward</button>' +
        '<button data-action="menu-upgrade">★ Upgrade' +
          (p.upgradeStatus ? '<span class="tick">✓</span>' : "") + "</button>" +
        '<button data-action="refresh">↻ Refresh</button>' +
        '<button data-action="toggle-theme">' + (isDark() ? "☀ Light mode" : "🌙 Dark mode") + "</button>" +
        '<div class="sep"></div>' +
        '<div class="menu-label">Switch account</div>' +
        savedAccounts.map((a) =>
          '<button data-action="switch-account" data-slot="' + esc(a.slot) + '">' +
          '<span class="acct-main"><span>' + esc(a.name || a.email) + "</span>" +
          '<span class="acct-email">' + esc(a.email) + "</span></span>" +
          (S.user && a.uid === S.user.uid ? '<span class="tick">✓</span>' : "") +
          "</button>").join("") +
        '<button data-action="add-account">＋ Add account</button>' +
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
    else if (S.sheet.type === "revise-reason") inner = reviseReasonSheetHtml();
    else if (S.sheet.type === "confirm") inner = confirmSheetHtml();
    else if (S.sheet.type === "store-buy") inner = buySheetHtml();
    else if (S.sheet.type === "store-claim") inner = claimSheetHtml();
    else if (S.sheet.type === "store-product-form") inner = productFormSheetHtml();
    else if (S.sheet.type === "store-shop-form") inner = shopFormSheetHtml();
    else if (S.sheet.type === "referral-image") inner = referralImageSheetHtml();
    else if (S.sheet.type === "job-report") inner = jobReportSheetHtml();
    return '<div class="overlay" data-action="overlay"><div class="sheet">' + inner + "</div></div>";
  }

  function render() {
    if (S.loading) {
      $app.innerHTML = '<div class="boot">Loading Go Earn Vehari…</div>';
      return;
    }
    if (!S.user || S.addingAccount) {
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
    if (action === "auth-mode") { S.authMode = el.dataset.mode; S.authBusy = false; S.error = ""; S.notice = ""; return render(); }
    if (action === "google-signin") return handleGoogleSignIn();
    if (action === "toggle-theme") {
      const next = isDark() ? "light" : "dark";
      localStorage.setItem("gev-theme", next);
      applyTheme(); S.menuOpen = false; return render();
    }
    if (action === "logout") return handleLogout();
    if (action === "add-account") return startAddAccount();
    if (action === "switch-account") return switchToAccount(el.dataset.slot);
    if (action === "cancel-add-account") return cancelAddAccount();
    if (action === "refresh") {
      S.menuOpen = false; render();
      await loadAll(); render(); toast("Refreshed.");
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
      if (kind === "store-tab") S.storeTab = value;
      if (kind === "my-store") S.myStoreFilter = value;
      if (kind === "admin-store-tab") S.adminStoreTab = value;
      if (kind === "admin-order") S.adminOrderFilter = value;
      if (kind === "admin-claim") S.adminClaimFilter = value;
      return render();
    }
    if (action === "open-task") {
      const task = S.tasks.find((t) => t.id === el.dataset.id);
      if (!task) return;
      const reviseSub = mySubsForTask(task.id).find(
        (s) => String(s.status).toLowerCase() === "revise");
      if (reviseSub) {
        S.sheet = { type: "proof", taskId: task.id, submissionId: reviseSub.id };
        return render();
      }
      const maxPos = Number(task.maxPos) || 1;
      if (positionsTaken(task.id) >= maxPos) {
        toast("Your positions on this task are full (" + maxPos + ").");
        return;
      }
      S.sheet = { type: "proof", taskId: el.dataset.id };
      return render();
    }
    if (action === "open-revise") {
      const task = S.tasks.find((t) => t.id === el.dataset.task);
      if (!task) return toast("Task not found — refresh and check.");
      S.sheet = { type: "proof", taskId: task.id, submissionId: el.dataset.id };
      return render();
    }
    if (action === "open-revise-reason") {
      S.sheet = {
        type: "revise-reason", source: el.dataset.source,
        kind: el.dataset.kind || "", id: el.dataset.id,
      };
      return render();
    }
    if (action === "send-revise") {
      const reason = ((document.getElementById("revise-reason") || {}).value || "").trim();
      if (!reason) return toast(S.sheet && S.sheet.source === "poster" ? "Write the revise reason — so the worker knows what to fix." : "Revise ki wajah likho — worker ko pata chale kya theek karna hai.");
      if (!S.sheet || S.sheet.type !== "revise-reason") return;
      if (S.sheet.source === "poster") return posterDecide(S.sheet.id, "revise", reason);
      return staffDecide(S.sheet.kind || "submission", S.sheet.id, "revise", reason);
    }
    if (action === "open-sheet") {
      if (el.dataset.sheet === "withdraw")
        S.wdDraft = { method: "Easypaisa", account: "", amount: "" };
      S.sheet = { type: el.dataset.sheet };
      return render();
    }
    if (action === "close-sheet") {
      const back = S.sheet && S.sheet.returnTaskId;
      S.sheet = back ? { type: "proof", taskId: back } : null;
      return render();
    }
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
        try { await navigator.share({ title: "Go Earn Vehari", text: "Join using my referral link:", url: link }); }
        catch (err) { /* user cancelled */ }
        return;
      }
      try {
        await navigator.clipboard.writeText(text);
        toast(action === "copy-code" ? "Referral code copied." : "Referral link copied.");
      } catch (err) {
        toast("Could not copy — please copy it manually.");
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
    if (action === "usdt-deposit-mode") {
      S.usdtDepDraft.mode = el.dataset.mode === "txid" ? "txid" : "sender";
      return render();
    }
    if (action === "usdt-verify-deposit") return usdtVerifyDeposit();
    // ---- Phase 2 actions ----
    if (action === "page-back") { S.page = null; return render(); }
    if (action === "open-profile") {
      S.page = { name: "profile" }; S.menuOpen = false; render();
      await loadMyProfile(); return render();
    }
    if (action === "profile-reload") {
      S.myProfile.loaded = false; render();
      await loadMyProfile(); return render();
    }
    if (action === "open-internet-reward") {
      S.page = { name: "internet-reward" }; S.menuOpen = false; render();
      await loadInternetReward(); return render();
    }
    if (action === "internet-reward-reload") {
      S.internetReward.loaded = false; render();
      await loadInternetReward(); return render();
    }
    if (action === "internet-reward-claim") return submitInternetRewardClaim();
    if (action === "internet-claim-done") return adminInternetClaimDone(el.dataset.id);
    if (action === "open-store") {
      S.page = { name: "store" }; S.menuOpen = false; render();
      await loadStore(); return render();
    }
    if (action === "store-reload") { await loadStore(); return render(); }
    if (action === "store-buy-open") { S.sheet = { type: "store-buy", id: el.dataset.id }; return render(); }
    if (action === "store-buy-confirm") return storeBuy(el.dataset.id);
    if (action === "store-claim-open") { S.sheet = { type: "store-claim", id: el.dataset.id }; return render(); }
    if (action === "store-claim-submit") return storeClaimSubmit();
    if (action === "store-product-new") { S.sheet = { type: "store-product-form", id: "" }; return render(); }
    if (action === "store-product-edit") { S.sheet = { type: "store-product-form", id: el.dataset.id }; return render(); }
    if (action === "store-product-save") return storeProductSave(el.dataset.id);
    if (action === "store-shop-new") { S.sheet = { type: "store-shop-form", id: "" }; return render(); }
    if (action === "store-shop-edit") { S.sheet = { type: "store-shop-form", id: el.dataset.id }; return render(); }
    if (action === "store-shop-save") return storeShopSave(el.dataset.id);
    if (action === "store-review") return storeReview(el.dataset.kind, el.dataset.id, el.dataset.decision);
    if (action === "store-delete") {
      const kind = el.dataset.kind;
      const item = (kind === "product" ? S.adminStore.products : S.adminStore.shops)
        .find((x) => x.id === el.dataset.id) || {};
      S.sheet = {
        type: "confirm",
        title: kind === "product" ? "Delete product?" : "Delete shop?",
        message: '"' + (item.name || "Item") + '" delete ho jayega. Purane orders/claims par asar nahi hoga.',
        confirmLabel: "Delete", confirmAction: "store-delete", id: el.dataset.id, kind,
      };
      return render();
    }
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
      if (sec === "store") { render(); await loadStore(); return render(); }
      if (sec === "referral-list" && !S.referralList.loaded) {
        render(); await loadReferralList(); return render();
      }
      if (sec === "reports") {
        render(); await loadAdminReports(); return render();
      }
      if (sec === "internet-reward") {
        render(); await loadAdminInternetClaims(); return render();
      }
      return render();
    }
    if (action === "employee-section") {
      S.employeeSection = ["templates", "referral-list"].includes(el.dataset.section)
        ? el.dataset.section : "review";
      S.page = null;
      if (S.employeeSection === "templates" && !S.adminTemplates.loaded) {
        render(); await loadAdminTemplates(); return render();
      }
      if (S.employeeSection === "referral-list" && !S.referralList.loaded) {
        render(); await loadReferralList(); return render();
      }
      return render();
    }
    if (action === "job-report-open") {
      S.sheet = { type: "job-report", id: el.dataset.id, returnTaskId: el.dataset.id }; return render();
    }
    if (action === "job-report-send") return sendJobReport(el.dataset.id);
    if (action === "job-hide") return toggleTaskPref("hide", el.dataset.id);
    if (action === "job-follow") return toggleTaskPref("follow", el.dataset.id);
    if (action === "job-block") {
      const task = S.tasks.find((t) => t.id === el.dataset.id);
      const identity = task ? posterIdentity(task) : "";
      if (identity && S.taskPrefs.blockedPosterUids.includes(identity)) {
        return toggleTaskPref("block", el.dataset.id);
      }
      S.sheet = {
        type: "confirm", title: "Block this buyer?",
        message: "All jobs from this poster will be hidden from your Tasks list. You can unblock anytime from a job page.",
        confirmLabel: "Block", confirmAction: "job-block", id: el.dataset.id, returnTaskId: el.dataset.id,
      };
      return render();
    }
    if (action === "report-resolve") return adminReportAction(el.dataset.id, "resolve");
    if (action === "report-delete") return adminReportAction(el.dataset.id, "delete");
    if (action === "referral-list-upload") return uploadReferralScreenshot();
    if (action === "referral-list-view") {
      S.sheet = { type: "referral-image", id: el.dataset.id }; return render();
    }
    if (action === "referral-list-delete") {
      const item = S.referralList.items.find((x) => x.id === el.dataset.id) || {};
      S.sheet = {
        type: "confirm", title: "Delete screenshot?",
        message: '"' + (item.title || "Referral list") + '" wala screenshot delete ho jayega.',
        confirmLabel: "Delete", confirmAction: "referral-list-delete", id: el.dataset.id,
      };
      return render();
    }
    if (action === "employee-post-template") {
      const tpl = S.adminTemplates.list.find((t) => t.id === el.dataset.id);
      if (!tpl) return;
      S.sheet = {
        type: "confirm", title: "Task post karoon?",
        message: '"' + (tpl.title || "Task") + '" — ' + money(tpl.reward) + " × " +
          (workerCount(tpl) || "—") + " workers. Task bilkul template jaisa post hoga, kuch change nahi hoga. " +
          "Post karne ke liye balance nahi chahiye — payment Admin balance se hogi.",
        confirmLabel: "Post task", confirmClass: "", confirmAction: "employee-post", id: tpl.id,
      };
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
      const wasEdit = isEditMode();
      S.draft = null;
      if (wasEdit) openMyJobsSilent("poster");
      else if (S.page) S.page = null; else S.adminSection = "review";
      return render();
    }
    if (action === "submit-post-form") return submitPostForm();
    if (action === "edit-job") {
      const task = taskById(el.dataset.id);
      if (task && el.dataset.kind === "poster" && task.postedBy === S.user.uid &&
          jobGroup(task) === "running") return openEditJob(task);
      S.sheet = { type: "edit-job", id: el.dataset.id }; return render();
    }
    if (action === "save-edit-job") {
      const title = ((document.getElementById("edit-job-title") || {}).value || "").trim();
      if (!title) return toast("Enter a title.");
      if (S.busy) return;
      S.busy = true; render();
      try {
        await db.collection("tasks").doc(el.dataset.id).update({ title, updatedAt: TS() });
        S.sheet = null; toast("Job updated.");
        await loadAll();
      } catch (err) { toast((err && err.message) || "Could not update the job."); }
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
          (isDelete ? "will be deleted." : "will be closed.") +
          " Pending/Needs Revise submissions will be rejected and the workers will be notified." +
          (refund > 0 ? " The remaining escrow, " + money(refund) + ", will be refunded to you" +
            (Number(task.platformFee) > 0 || task.platformFee == null
              ? " (platform fee is not refunded)." : ".") : ""),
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
      catch (err) { toast((err && err.message) || "Could not save the template."); }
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
        if (kind === "admin" && !isAdminUser()) return toast("Only an admin can use an admin template.");
        if (kind === "admin") S.tab = "admin";
        return openPostForm("use-template", kind, tpl);
      }
      return openPostForm("template-edit", kind, tpl, tpl.id);
    }
    if (action === "delete-template") {
      const tpl = S.templates.find((t) => t.id === el.dataset.id) || {};
      S.sheet = {
        type: "confirm", title: "Delete template?",
        message: '"' + (tpl.title || "Template") + '" will be deleted.',
        confirmLabel: "Delete", confirmAction: "delete-template", id: el.dataset.id,
      };
      return render();
    }
    if (action === "confirm-yes") {
      const sheet = S.sheet;
      S.sheet = null;
      if (sheet.confirmAction === "job-block") return toggleTaskPref("block", sheet.id);
      if (sheet.confirmAction === "employee-post") return postFromAdminTemplate(sheet.id);
      if (sheet.confirmAction === "close") return closeOrDeleteJob(sheet.id, false);
      if (sheet.confirmAction === "delete") return closeOrDeleteJob(sheet.id, true);
      if (sheet.confirmAction === "store-delete") {
        if (S.busy) return;
        S.busy = true; render();
        try {
          await apiPost("/api/store/admin/delete", { kind: sheet.kind, id: sheet.id });
          toast("Delete ho gaya.");
          await loadAll();
        } catch (err) { toast((err && err.message) || "Delete nahi ho saka."); }
        finally { S.busy = false; render(); }
        return;
      }
      if (sheet.confirmAction === "referral-list-delete") {
        if (S.busy) return;
        S.busy = true; render();
        try {
          await apiPost("/api/referral-list/delete", { id: sheet.id });
          toast("Screenshot delete ho gaya.");
          S.referralList.loaded = false;
          await loadReferralList();
        } catch (err) { toast((err && err.message) || "Delete nahi ho saka."); }
        finally { S.busy = false; render(); }
        return;
      }
      if (sheet.confirmAction === "delete-template") {
        if (S.busy) return;
        S.busy = true; render();
        try {
          await db.collection("job_templates").doc(sheet.id).delete();
          toast("Template deleted.");
          await loadAll();
        } catch (err) { toast((err && err.message) || "Could not delete the template."); }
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
    if (el.id === "usdt-sender") { S.usdtDepDraft.sender = el.value; return; }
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
    if (el.id === "store-search") {
      S.storeSearch = el.value;
      const list = document.getElementById("store-products-list");
      if (list) {
        const wrap = document.createElement("div");
        wrap.innerHTML = storeProductsHtml();
        const fresh = wrap.querySelector("#store-products-list");
        if (fresh) list.innerHTML = fresh.innerHTML;
      }
      return;
    }
    if (el.id === "claim-amount" || el.id === "claim-shop") {
      const shop = (S.store.shops || []).find((x) => x.id ===
        ((document.getElementById("claim-shop") || {}).value || ""));
      const amount = Number((document.getElementById("claim-amount") || {}).value) || 0;
      const preview = document.getElementById("claim-preview");
      if (preview && shop) {
        preview.textContent = amount > 0
          ? "Cashback you will get: " + money2(storeCashback(amount, shop.cashbackPct)) +
            " (" + shop.cashbackPct + "%, after admin approval)."
          : "Cashback: you will get " + shop.cashbackPct + "% of the order amount (after admin approval).";
      }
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
      if ((el.dataset.draft === "workerCount" || el.dataset.draft === "reward") &&
          S.draft.kind === "poster") {
        const workers = Number(S.draft.workerCount) || 0;
        const total = document.getElementById("hold-total");
        const breakdown = document.getElementById("hold-breakdown");
        if (isEditMode()) {
          const edit = editPreview();
          if (total) total.textContent = editDeltaText(edit.deltaCents);
          if (breakdown) breakdown.textContent = "Approved " + edit.approved +
            " · Pending " + edit.pending + " · Remaining slots " + edit.calc.remaining +
            " · Currently held " + money(edit.calc.heldCents / 100);
        } else {
          const fee = posterFee();
          if (total) total.textContent = money(posterHold(workers, fee, S.draft.reward));
          if (breakdown) breakdown.textContent = posterHoldBreakdown(workers, fee, S.draft.reward);
        }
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

  // Change events (proof file inputs show file name only, no preview).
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
    if (el.id === "claim-file") {
      const file = el.files && el.files[0];
      const slot = document.getElementById("claim-preview-img");
      if (slot && file) {
        slot.innerHTML = '<img class="thumb" alt="Selected screenshot" src="' +
          URL.createObjectURL(file) + '" />';
      }
      return;
    }
    if (el.id === "claim-shop") {
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
  });

  // ------------------------------------------------------------------- boot
  // Restore the last active account slot (its Firebase session persists
  // on this device), then pick up any Google redirect result on the exact
  // slot that started it — that may be an Add account slot, not the
  // previously active one.
  (async function bootAuth() {
    let savedActive = "main";
    try { savedActive = localStorage.getItem(ACTIVE_ACCOUNT_KEY) || "main"; } catch (e) { /* ignore */ }
    if (savedActive !== "main" && savedAccounts.some((a) => a.slot === savedActive))
      setActiveInstance(savedActive);
    let pendingSlot = "";
    try { pendingSlot = sessionStorage.getItem(PENDING_GOOGLE_SLOT_KEY) || ""; } catch (e) { /* ignore */ }
    if (pendingSlot) {
      try {
        const inst = instanceFor(pendingSlot);
        const result = await inst.auth.getRedirectResult();
        if (result && result.user) {
          if (pendingSlot !== activeSlot) {
            pendingAdd = { slot: pendingSlot, prevSlot: activeSlot, prevUser: null, reauth: false };
            S.addingAccount = true;
          }
          app = inst.app; auth = inst.auth; db = inst.db;
          const ref = pendingGoogleRef();
          await finalizeAuth(result.user, result.user.displayName || "", ref);
          render();
          return;
        }
      } catch (err) {
        S.error = friendlyAuthError(err);
      }
      try { sessionStorage.removeItem(PENDING_GOOGLE_SLOT_KEY); } catch (e) { /* ignore */ }
      setActiveInstance(activeSlot);
    }
    attachAuthListener();
  })();

  loadServerConfig(); // /api/config on load; loadAll refreshes it too
  render();
})();
