// Go Earn Vehari — standalone server (Phase 3: payments + push + sweep)
//
// One Express server: serves the static frontend from public/ and API
// endpoints under /api/. The browser talks to Firebase Auth + Firestore
// directly (no relay needed outside Muse). firebase-admin is used ONLY
// for work a member cannot do under Firestore Rules: recording a sign-up
// referral and the Phase 2 settlement endpoints (poster settle, upgrade
// bonus settle, staff review), which move money between members.
//
// Settlement pattern (all endpoints below): service account from env only
// (missing/invalid -> clear 503, rest of the app still runs) -> verify the
// caller's Firebase ID token -> re-read live Firestore documents with the
// admin SDK -> move money inside a Firestore transaction. Client-sent
// amounts/status are never trusted, and every settlement is idempotent:
// a record that is no longer pending is never paid twice.
//
// Phase 3 (below the Phase 2 settlements): Binance Pay / Easypaisa auto
// deposit (server creates the order, server queries the gateway before
// crediting — client claims are never trusted), USDT on-chain deposit
// verify (BEP20/TRC20) + hot-wallet auto withdraw, FCM push alongside the
// in-app notifications, and the auto-approve sweep (settings
// autoApproveHours for manual deposits + admin-task submissions, poster
// autoApproveDays for poster tasks) settling through the same internal
// transaction functions as the manual endpoints. PayPal is not included.
// Secrets come from env vars only (see .env.example). Never in code.

const path = require("path");
const crypto = require("crypto");
const express = require("express");

const app = express();
const PORT = process.env.PORT || 3000;

app.disable("x-powered-by");
app.use("/api/store/claim", express.json({ limit: "1.2mb" })); // claim screenshot data URL
app.use("/api/resubmit-proof", express.json({ limit: "1.2mb" })); // revised proof screenshot data URL
app.use("/api/referral-list/upload", express.json({ limit: "1.2mb" })); // referral list screenshot data URL
app.use(express.json({ limit: "64kb" }));
// Malformed JSON body -> 400 JSON (never Express's default HTML error page).
app.use((err, req, res, next) => {
  if (err && (err.type === "entity.parse.failed" || err instanceof SyntaxError)) {
    return res.status(400).json({ ok: false, error: "Malformed request body." });
  }
  return next(err);
});

// ---------------------------------------------------------------------------
// firebase-admin (lazy, optional in Phase 1)
// ---------------------------------------------------------------------------
let adminApp = null;
let adminInitError = null;

function getAdmin() {
  if (adminApp) return adminApp;
  if (adminInitError) return null;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    adminInitError = "FIREBASE_SERVICE_ACCOUNT_JSON is not set on the server";
    return null;
  }
  try {
    const admin = require("firebase-admin");
    const serviceAccount = JSON.parse(raw);
    adminApp = admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    return adminApp;
  } catch (err) {
    adminInitError = "FIREBASE_SERVICE_ACCOUNT_JSON is set but invalid: " + err.message;
    return null;
  }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    app: "go-earn-vehari-standalone",
    phase: 3,
    serviceAccountConfigured: Boolean(getAdmin()),
  });
});

// GET /api/config (no auth): which Phase 3 money features are configured.
// Booleans only — secret values are never returned.
app.get("/api/config", async (req, res) => {
  let usdtAutoWithdrawConfigured = false;
  if (process.env.USDT_HOT_WALLET_PRIVATE_KEY && getAdmin()) {
    try {
      const admin = require("firebase-admin");
      const settings = await readSettings(admin.firestore());
      usdtAutoWithdrawConfigured = isNonEmptyString(settings.usdtHotWalletAddress);
    } catch (err) {
      console.error("config: could not read settings:", err.message);
    }
  }
  res.json({
    ok: true,
    phase: 3,
    binancePayConfigured: binancePayConfigured(),
    easypaisaConfigured: easypaisaConfigured(),
    binancePayTestMode: envBool("BINANCE_PAY_TEST_MODE"),
    easypaisaTestMode: envBool("EASYPAISA_TEST_MODE"),
    usdtAutoWithdrawConfigured,
    serviceAccountConfigured: Boolean(getAdmin()),
  });
});

// POST /api/record-referral
// Body: { referralCode: string }
// Header: Authorization: Bearer <Firebase ID token of the new member>
// Resolves the code to the referrer and creates the pending sign-up
// referral record (the $1 bonus is paid later, when the referred member
// upgrades — that settlement endpoint is Phase 2). Idempotent: a second
// call for the same member returns the existing record state.
app.post("/api/record-referral", async (req, res) => {
  const adminAppInstance = getAdmin();
  if (!adminAppInstance) {
    return res.status(503).json({
      ok: false,
      error:
        "Referral recording is not configured on the server yet (" +
        adminInitError +
        "). Set FIREBASE_SERVICE_ACCOUNT_JSON in the server .env.",
    });
  }

  const authHeader = req.get("authorization") || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  const referralCode = String((req.body && req.body.referralCode) || "").trim();
  if (!idToken) return res.status(401).json({ ok: false, error: "Missing sign-in token." });
  if (!referralCode) return res.status(400).json({ ok: false, error: "Missing referralCode." });

  const admin = require("firebase-admin");
  const db = admin.firestore();

  let uid;
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    uid = decoded.uid;
  } catch (err) {
    return res.status(401).json({ ok: false, error: "Invalid sign-in token." });
  }

  try {
    // Resolve the referral code (a member cannot read other users docs
    // under Firestore Rules, which is why this runs server-side).
    const referrerSnap = await db
      .collection("users")
      .where("referralCode", "==", referralCode)
      .limit(1)
      .get();
    if (referrerSnap.empty) {
      return res.json({ ok: false, recorded: false, reason: "code-not-found" });
    }
    const referrerUid = referrerSnap.docs[0].id;
    if (referrerUid === uid) {
      return res.json({ ok: false, recorded: false, reason: "own-code" });
    }

    // Dedupe: one sign-up referral record per referred member.
    const existing = await db
      .collection("referrals")
      .where("referredUid", "==", uid)
      .limit(20)
      .get();
    const already = existing.docs.some((d) => {
      const data = d.data();
      return !data.kind || data.kind === "signup";
    });
    if (already) {
      return res.json({ ok: true, recorded: false, reason: "already-recorded" });
    }

    const [memberDoc, settingsDoc] = await Promise.all([
      db.collection("users").doc(uid).get(),
      db.collection("settings").doc("app").get(),
    ]);
    const member = memberDoc.exists ? memberDoc.data() : {};
    const settings = settingsDoc.exists ? settingsDoc.data() : {};
    const bonus =
      typeof settings.referralBonus === "number" ? settings.referralBonus : 1;

    await db.collection("referrals").add({
      referredUid: uid,
      referrerUid,
      referredName: member.name || "",
      referredEmail: member.email || "",
      reward: bonus,
      status: "pending",
      kind: "signup",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return res.json({ ok: true, recorded: true });
  } catch (err) {
    console.error("record-referral failed:", err);
    return res.status(500).json({ ok: false, error: "Could not record the referral." });
  }
});

// ---------------------------------------------------------------------------
// Phase 2 settlement endpoints
//
// Shared behavior: missing service account -> 503 (checked first, same as
// record-referral, so it stays testable); missing/invalid token -> 401;
// malformed body -> 400; not found -> 404; forbidden -> 403; already
// reviewed/settled -> 409 { reason: "already-reviewed" }.
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

function sendApiError(res, err, logLabel) {
  if (err instanceof ApiError) {
    const body = { ok: false, error: err.message };
    if (err.reason) body.reason = err.reason;
    return res.status(err.status).json(body);
  }
  console.error(logLabel + " failed:", err);
  return res.status(500).json({ ok: false, error: "Something went wrong. Please try again." });
}

// Round to cents; all money arithmetic goes through this.
function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

// Finite number from a Firestore field, else the fallback.
function num(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function money(amount) {
  return "$" + round2(amount).toFixed(2);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// Service-account gate, checked before auth (record-referral pattern).
// Returns { admin, db } or null after sending the 503.
function requireAdmin(res, what) {
  if (!getAdmin()) {
    res.status(503).json({
      ok: false,
      error:
        what +
        " is not configured on the server yet (" +
        adminInitError +
        "). Set FIREBASE_SERVICE_ACCOUNT_JSON in the server .env.",
    });
    return null;
  }
  const admin = require("firebase-admin");
  return { admin, db: admin.firestore() };
}

// Verify the caller's Firebase ID token. Returns uid, or null after 401.
async function authenticate(req, res, admin) {
  const authHeader = req.get("authorization") || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!idToken) {
    res.status(401).json({ ok: false, error: "Missing sign-in token." });
    return null;
  }
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    return decoded.uid;
  } catch (err) {
    res.status(401).json({ ok: false, error: "Invalid sign-in token." });
    return null;
  }
}

function serverTimestamp(admin) {
  return admin.firestore.FieldValue.serverTimestamp();
}

// Queue a notification document inside a transaction. When the handler
// passes a pushQueue array, the same { uid, title, message } is collected
// there and flushed as FCM push after the transaction commits (push is
// best-effort and must never roll back money).
function txNotify(tx, db, admin, uid, title, message, pushQueue) {
  if (!uid) return;
  tx.set(db.collection("notifications").doc(), {
    uid,
    title,
    message,
    read: false,
    createdAt: serverTimestamp(admin),
  });
  if (Array.isArray(pushQueue)) pushQueue.push({ uid, title, message });
}

// Apply balance deltas (Map uid -> delta) in one update per user, so a
// member who is e.g. both poster and referrer is credited exactly once
// with the combined amount. userDataByUid must hold every uid's live doc.
function txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas) {
  for (const [uid, delta] of deltas) {
    if (!delta) continue;
    const data = userDataByUid.get(uid);
    tx.update(db.collection("users").doc(uid), {
      mainBalance: round2(num(data && data.mainBalance, 0) + delta),
      updatedAt: serverTimestamp(admin),
    });
  }
}

function addDelta(deltas, uid, amount) {
  if (!uid || !amount) return;
  deltas.set(uid, round2((deltas.get(uid) || 0) + amount));
}

// Resolve a worker's referrer inside a transaction (reads only; call
// before any writes). Signup referrals record first (kind "signup" or
// missing, any status — it identifies the referrer even after the bonus
// was credited); fallback: worker.referredBy code -> referralCode lookup.
// Never the worker themself. Returns referrerUid or null.
async function txResolveReferrerUid(tx, db, workerUid, workerData) {
  const referralsSnap = await tx.get(
    db.collection("referrals").where("referredUid", "==", workerUid).limit(20)
  );
  for (const doc of referralsSnap.docs) {
    const data = doc.data();
    if ((!data.kind || data.kind === "signup") && data.referrerUid && data.referrerUid !== workerUid) {
      return data.referrerUid;
    }
  }
  const code = workerData && typeof workerData.referredBy === "string" ? workerData.referredBy.trim() : "";
  if (code) {
    const byCode = await tx.get(
      db.collection("users").where("referralCode", "==", code).limit(1)
    );
    if (!byCode.empty && byCode.docs[0].id !== workerUid) {
      return byCode.docs[0].id;
    }
  }
  return null;
}

// Read a users doc inside a transaction into the map. Returns its data,
// or null when the document does not exist.
async function txReadUser(tx, db, userDataByUid, uid) {
  if (userDataByUid.has(uid)) return userDataByUid.get(uid);
  const snap = await tx.get(db.collection("users").doc(uid));
  const data = snap.exists ? snap.data() : null;
  userDataByUid.set(uid, data);
  return data;
}

// Submissions still occupying a slot on a task (pending rating or
// needs-revise), excluding one id. Used so a task never finishes and
// refunds its leftover escrow while a revise is still outstanding.
async function txOutstandingCount(tx, db, taskId, excludeId) {
  const snap = await tx.get(
    db.collection("task_submissions").where("taskId", "==", taskId).limit(1000)
  );
  let count = 0;
  snap.docs.forEach((doc) => {
    if (doc.id === excludeId) return;
    const status = String((doc.data() || {}).status || "").toLowerCase();
    if (status === "pending" || status === "revise") count++;
  });
  return count;
}

function cleanReviseReason(value) {
  return typeof value === "string" ? value.trim().slice(0, 500) : "";
}

// POST /api/poster-settle
// Body: { submissionId, decision: "approve" | "reject" | "revise", reason? }
// "revise" (Needs Revise) asks the worker to fix and resubmit the same
// submission: no money moves, the slot/escrow stay held. Approve is
// only from pending (never directly from revise without new proof);
// reject is allowed from pending or revise.
// The poster approves/rejects a submission on their own task. Approval
// pays the worker from the escrow held at posting, pays the 10% referral
// commission from the held commission pool (to the referrer, or back to
// the poster when the worker has no referrer), and finishes + refunds
// leftover holds when the worker count is reached. Reject moves no money.
// Internal transaction shared with the auto-approve sweep: actorUid is the
// poster's uid for manual review, or "system" for poster auto-approve
// (poster check skipped, poster also notified).
async function posterSettleTx(tx, admin, db, { submissionId, decision, reason, actorUid, pushQueue }) {
  const submissionRef = db.collection("task_submissions").doc(submissionId);
  const submissionSnap = await tx.get(submissionRef);
  if (!submissionSnap.exists) throw new ApiError(404, "Submission not found.");
  const submission = submissionSnap.data();

  if (!submission.taskId) throw new ApiError(404, "Task not found.");
  const taskRef = db.collection("tasks").doc(submission.taskId);
  const taskSnap = await tx.get(taskRef);
  if (!taskSnap.exists) throw new ApiError(404, "Task not found.");
  const task = taskSnap.data();

  if (actorUid !== "system" && task.postedBy !== actorUid) {
    throw new ApiError(403, "Only the member who posted this task can review its submissions.");
  }
  const subStatus = String(submission.status || "").toLowerCase();
  const reviewable = decision === "reject"
    ? subStatus === "pending" || subStatus === "revise"
    : subStatus === "pending";
  if (!reviewable) {
    throw new ApiError(409, "This submission has already been reviewed.", "already-reviewed");
  }

  const workerUid = submission.uid || "";
  const taskTitle = task.title || submission.taskTitle || "your task";

  if (decision === "revise") {
    const reviseReason = cleanReviseReason(reason);
    if (!reviseReason) {
      throw new ApiError(400, "A reason for the revision is required.", "reason-required");
    }
    tx.update(submissionRef, {
      status: "revise",
      reviseReason,
      revisedAt: serverTimestamp(admin),
      reviseCount: Math.floor(num(submission.reviseCount, 0)) + 1,
      reviewedBy: actorUid,
      updatedAt: serverTimestamp(admin),
    });
    txNotify(
      tx, db, admin, workerUid,
      "Please revise your proof",
      'Please revise your proof: ' + reviseReason + ' ("' + taskTitle +
        '"). Please send your proof again from My submissions.'
    , pushQueue);
    return {
      decision, submissionId,
      workerReward: 0, commission: 0, commissionTo: null, taskClosed: false,
    };
  }

  if (decision === "reject") {
    // If the worker count was already reached and this was the last
    // outstanding slot, finish the task and refund leftover holds now
    // (approval deliberately did not close it while revise/pending
    // submissions were outstanding).
    const workerCount = Math.floor(num(task.workerCount, 0));
    const approvedSoFar = Math.floor(num(task.approvedCount, 0));
    const outstanding = await txOutstandingCount(tx, db, submission.taskId, submissionId);
    const taskClosed = workerCount > 0 && approvedSoFar >= workerCount && outstanding === 0;
    const refund = taskClosed
      ? round2(num(task.escrowHeld, 0) + num(task.commissionHold, 0)) : 0;
    let posterData = null;
    if (refund > 0) {
      const userDataByUid = new Map();
      posterData = await txReadUser(tx, db, userDataByUid, task.postedBy);
      if (posterData) {
        const deltas = new Map();
        addDelta(deltas, task.postedBy, refund);
        txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);
      }
    }
    if (taskClosed) {
      tx.update(taskRef, {
        status: "finished", escrowHeld: 0, commissionHold: 0,
        updatedAt: serverTimestamp(admin),
      });
    }
    tx.update(submissionRef, {
      status: "rejected",
      reviewedAt: serverTimestamp(admin),
      reviewedBy: actorUid,
      updatedAt: serverTimestamp(admin),
    });
    txNotify(
      tx, db, admin, workerUid,
      "Task submission rejected",
      'Your submission for "' + taskTitle + '" was rejected by the poster.'
    , pushQueue);
    return {
      decision, submissionId,
      workerReward: 0, commission: 0, commissionTo: null, taskClosed,
    };
  }

  // Approve: gather every live doc before writing anything.
  const reward = round2(num(task.reward, num(submission.reward, 0.1)));
  const commission = round2(reward * 0.1);
  const escrowHeld = num(task.escrowHeld, 0);
  const commissionHold = num(task.commissionHold, 0);
  const workerCount = Math.floor(num(task.workerCount, 0));
  const approvedCount = Math.floor(num(task.approvedCount, 0)) + 1;
  const outstanding = await txOutstandingCount(tx, db, submission.taskId, submissionId);
  const taskClosed = workerCount > 0 && approvedCount >= workerCount && outstanding === 0;
  // Defensive: the poster already paid the full hold at posting, so a
  // short/missing escrow field (legacy tasks) never blocks approval —
  // pools just floor at 0.
  const escrowShort = escrowHeld < reward;
  const newEscrowHeld = Math.max(0, round2(escrowHeld - reward));
  const newCommissionHold = Math.max(0, round2(commissionHold - commission));
  const refund = taskClosed ? round2(newEscrowHeld + newCommissionHold) : 0;

  const userDataByUid = new Map();
  const workerData = workerUid ? await txReadUser(tx, db, userDataByUid, workerUid) : null;
  if (!workerData) throw new ApiError(404, "Worker account not found.");
  const posterData = await txReadUser(tx, db, userDataByUid, task.postedBy);
  if (!posterData) throw new ApiError(404, "Poster account not found.");

  let referrerUid = await txResolveReferrerUid(tx, db, workerUid, workerData);
  if (referrerUid) {
    const referrerData = await txReadUser(tx, db, userDataByUid, referrerUid);
    if (!referrerData) referrerUid = null; // stale record: commission returns to poster
  }

  const deltas = new Map();
  addDelta(deltas, workerUid, reward);
  let commissionTo = null;
  if (commission > 0) {
    if (referrerUid) {
      addDelta(deltas, referrerUid, commission);
      commissionTo = "referrer";
    } else {
      addDelta(deltas, task.postedBy, commission);
      commissionTo = "poster";
    }
  }
  addDelta(deltas, task.postedBy, refund);
  txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);

  if (referrerUid && commission > 0) {
    tx.set(db.collection("referrals").doc(), {
      referredUid: workerUid,
      referrerUid,
      reward: commission,
      status: "credited",
      kind: "commission",
      taskId: submission.taskId,
      submissionId,
      createdAt: serverTimestamp(admin),
    });
  }

  const taskUpdate = {
    escrowHeld: taskClosed ? 0 : newEscrowHeld,
    commissionHold: taskClosed ? 0 : newCommissionHold,
    approvedCount,
    updatedAt: serverTimestamp(admin),
  };
  if (taskClosed) taskUpdate.status = "finished";
  tx.update(taskRef, taskUpdate);

  tx.update(submissionRef, {
    status: "approved",
    reviewedAt: serverTimestamp(admin),
    reviewedBy: actorUid,
    updatedAt: serverTimestamp(admin),
  });

  txNotify(
    tx, db, admin, workerUid,
    "Task approved",
    'Your submission for "' + taskTitle + '" was approved. ' +
      money(reward) + " added to your balance."
  , pushQueue);
  if (actorUid === "system") {
    txNotify(
      tx, db, admin, task.postedBy,
      "Task auto-approved",
      'A submission for "' + taskTitle + '" was automatically approved ' +
        "after the auto-approve time. " + money(reward) +
        " was paid to the worker from your held amount.",
      pushQueue
    );
  }

  return {
    decision, submissionId,
    workerReward: reward, commission, commissionTo, taskClosed,
    escrowShort,
  };
}

app.post("/api/poster-settle", async (req, res) => {
  const ctx = requireAdmin(res, "Poster settlement");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  const body = req.body || {};
  const submissionId = isNonEmptyString(body.submissionId) ? body.submissionId.trim() : "";
  const decision = body.decision;
  const reason = cleanReviseReason(body.reason);
  if (!submissionId || !["approve", "reject", "revise"].includes(decision) ||
      (decision === "revise" && !reason)) {
    return res.status(400).json({
      ok: false,
      error: 'Expected { submissionId, decision: "approve" | "reject" | "revise", reason (required for revise) }.',
    });
  }

  try {
    const pushQueue = [];
    const result = await db.runTransaction((tx) =>
      posterSettleTx(tx, admin, db, { submissionId, decision, reason, actorUid: uid, pushQueue })
    );
    await flushPushQueue(admin, db, pushQueue);
    if (result.escrowShort) {
      console.warn(
        "poster-settle: escrowHeld was below the reward for submission " +
          submissionId + " (legacy/short hold) — worker paid, pool floored at 0."
      );
    }
    delete result.escrowShort;
    return res.json({ ok: true, ...result });
  } catch (err) {
    return sendApiError(res, err, "poster-settle");
  }
});

// POST /api/resubmit-proof
// Body: { submissionId, screenshotUrl, textProof }
// Worker resubmits the SAME submission after Needs Revise: status goes
// back to pending with the new proof, previous revise reason is kept
// for the reviewer, and createdAt moves to the resubmit time so the
// auto-approve timer restarts from the new proof (original kept in
// originalCreatedAt). Server-side so no Firestore Rules change is
// needed; ownership + status are re-checked in the transaction.
// Double-tap safe: an already-resubmitted (pending) submission returns
// ok without overwriting the proof again.
app.post("/api/resubmit-proof", async (req, res) => {
  const ctx = requireAdmin(res, "Proof resubmission");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  const body = req.body || {};
  const submissionId = isNonEmptyString(body.submissionId) ? body.submissionId.trim() : "";
  const screenshotUrl = typeof body.screenshotUrl === "string" ? body.screenshotUrl : "";
  const textProof = typeof body.textProof === "string" ? body.textProof.trim().slice(0, 5000) : "";
  if (!submissionId || (!screenshotUrl && !textProof) || screenshotUrl.length > 1000000) {
    return res.status(400).json({
      ok: false,
      error: "Expected { submissionId, screenshotUrl and/or textProof }.",
    });
  }

  try {
    const pushQueue = [];
    const result = await db.runTransaction(async (tx) => {
      const submissionRef = db.collection("task_submissions").doc(submissionId);
      const submissionSnap = await tx.get(submissionRef);
      if (!submissionSnap.exists) throw new ApiError(404, "Submission not found.");
      const submission = submissionSnap.data();
      if (submission.uid !== uid) {
        throw new ApiError(403, "This submission is not yours.");
      }
      const status = String(submission.status || "").toLowerCase();
      if (status === "pending" && submission.previousReviseReason) {
        return { resubmitted: false, alreadyResubmitted: true };
      }
      if (status !== "revise") {
        throw new ApiError(409, "This submission is not awaiting revision.", "not-revise");
      }
      if (!submission.taskId) throw new ApiError(404, "Task not found.");
      const taskRef = db.collection("tasks").doc(submission.taskId);
      const taskSnap = await tx.get(taskRef);
      if (!taskSnap.exists) throw new ApiError(404, "Task not found.");
      const task = taskSnap.data();
      const taskStatus = String(task.status || "active").toLowerCase();
      if (["closed", "finished", "completed", "hidden", "deleted"].includes(taskStatus)) {
        throw new ApiError(409, "This task is closed — you cannot send proof again.", "task-closed");
      }

      const update = {
        status: "pending",
        screenshotUrl,
        textProof,
        previousReviseReason: submission.reviseReason || "",
        reviseReason: "",
        resubmittedAt: serverTimestamp(admin),
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
        reward: round2(num(task.reward, num(submission.reward, 0))),
      };
      if (!submission.originalCreatedAt && submission.createdAt) {
        update.originalCreatedAt = submission.createdAt;
      }
      tx.update(submissionRef, update);

      const notifyUid = task.postedBy || task.createdByAdmin || "";
      if (notifyUid && notifyUid !== uid) {
        txNotify(
          tx, db, admin, notifyUid,
          "Proof sent again",
          'The worker has revised and sent the proof again for "' + (task.title || submission.taskTitle || "task") +
            '". Please review it.',
          pushQueue
        );
      }
      return { resubmitted: true, alreadyResubmitted: false };
    });
    await flushPushQueue(admin, db, pushQueue);
    return res.json({ ok: true, submissionId, ...result });
  } catch (err) {
    return sendApiError(res, err, "resubmit-proof");
  }
});

// POST /api/upgrade-bonus-settle
// Body: {} (ignored). The caller is the member who just upgraded; pays the
// pending sign-up referral bonus to their referrer, exactly once. Repeat
// calls (and calls before upgrading) are harmless no-ops.
app.post("/api/upgrade-bonus-settle", async (req, res) => {
  const ctx = requireAdmin(res, "Referral bonus settlement");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  try {
    const pushQueue = [];
    const result = await db.runTransaction(async (tx) => {
      const callerSnap = await tx.get(db.collection("users").doc(uid));
      const caller = callerSnap.exists ? callerSnap.data() : null;
      if (!caller || caller.upgradeStatus !== true) {
        return { paid: false, reason: "not-upgraded" };
      }

      const referralsSnap = await tx.get(
        db.collection("referrals").where("referredUid", "==", uid).limit(20)
      );
      const pendingDoc = referralsSnap.docs.find((doc) => {
        const data = doc.data();
        return data.status === "pending" && (!data.kind || data.kind === "signup");
      });
      if (!pendingDoc) return { paid: false, reason: "no-pending-referral" };

      // Re-read the referral itself so a concurrent settle can't double-pay.
      const referralRef = db.collection("referrals").doc(pendingDoc.id);
      const referralSnap = await tx.get(referralRef);
      const referral = referralSnap.exists ? referralSnap.data() : null;
      if (!referral || referral.status !== "pending") {
        return { paid: false, reason: "no-pending-referral" };
      }
      const referrerUid = referral.referrerUid;
      if (!referrerUid || referrerUid === uid) {
        return { paid: false, reason: "no-pending-referral" };
      }

      const [referrerSnap, settingsSnap] = await Promise.all([
        tx.get(db.collection("users").doc(referrerUid)),
        tx.get(db.collection("settings").doc("app")),
      ]);
      if (!referrerSnap.exists) throw new ApiError(404, "Referrer account not found.");
      const referrer = referrerSnap.data();
      const settings = settingsSnap.exists ? settingsSnap.data() : {};

      let amount = num(referral.reward, NaN);
      if (!Number.isFinite(amount) || amount <= 0) {
        amount = num(settings.referralBonus, 1);
      }
      amount = round2(amount);

      tx.update(referralRef, {
        status: "credited",
        creditedAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      });
      tx.update(db.collection("users").doc(referrerUid), {
        mainBalance: round2(num(referrer.mainBalance, 0) + amount),
        updatedAt: serverTimestamp(admin),
      });
      txNotify(
        tx, db, admin, referrerUid,
        "Referral bonus",
        "Your referred member upgraded. " + money(amount) +
          " referral bonus added to your balance."
      , pushQueue);

      return { paid: true, amount };
    });

    await flushPushQueue(admin, db, pushQueue);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return sendApiError(res, err, "upgrade-bonus-settle");
  }
});

// POST /api/staff-review
// Body: { kind: "submission" | "deposit" | "withdrawal", id, decision }
// Admin/employee review queues. Employees review task submissions
// only — deposits/withdrawals are admin-only (enforced below, system
// sweep excepted). Submissions here are admin-posted tasks
// only (posters settle their own via /api/poster-settle); reward +
// referral commission on admin tasks are funded from the ADMIN balance
// (task owner), never the employee's — employee needs no balance to
// post from a template or to approve. Gateway
// deposits are refused — Phase 3 verifies those with the gateway itself.
// Internal transaction shared with the auto-approve sweep (actorUid
// "system"); withdrawals are never swept.
async function staffReviewTx(tx, admin, db, { kind, id, decision, reason, actorUid, pushQueue }) {
  // actorUid "system" = auto-approve sweep (no caller document; the
  // sweep only ever approves manual deposits + admin-task submissions,
  // and the gateway/poster guards below still apply).
  let caller = null;
  if (actorUid !== "system") {
    const callerSnap = await tx.get(db.collection("users").doc(actorUid));
    caller = callerSnap.exists ? callerSnap.data() : null;
    if (!caller || (caller.isAdmin !== true && caller.isEmployee !== true)) {
      throw new ApiError(403, "Only admin or employee accounts can review.");
    }
    // Deposits/withdrawals are admin-only: employees must not approve
    // or reject them, even by calling this endpoint directly.
    if (kind !== "submission" && caller.isAdmin !== true) {
      throw new ApiError(
        403,
        "Deposit/withdrawal review sirf Admin kar sakta hai — employee nahi.",
        "admin-only-review"
      );
    }
  }

  const collections = {
    submission: "task_submissions",
    deposit: "deposits",
    withdrawal: "withdraws",
  };
  const targetRef = db.collection(collections[kind]).doc(id);
  const targetSnap = await tx.get(targetRef);
  if (!targetSnap.exists) throw new ApiError(404, "Record not found.");
  const target = targetSnap.data();

  const reviewedFields = {
    reviewedAt: serverTimestamp(admin),
    reviewedBy: actorUid,
    updatedAt: serverTimestamp(admin),
  };

  if (kind === "submission") {
    if (!target.taskId) throw new ApiError(404, "Task not found.");
    const taskRef = db.collection("tasks").doc(target.taskId);
    const taskSnap = await tx.get(taskRef);
    if (!taskSnap.exists) throw new ApiError(404, "Task not found.");
    const task = taskSnap.data();

    if (task.postedBy) {
      throw new ApiError(403, "Poster tasks are reviewed by the poster, not staff.");
    }
    const subStatus = String(target.status || "").toLowerCase();
    const reviewable = decision === "reject"
      ? subStatus === "pending" || subStatus === "revise"
      : subStatus === "pending";
    if (!reviewable) {
      throw new ApiError(409, "This submission has already been reviewed.", "already-reviewed");
    }

    const workerUid = target.uid || "";
    const taskTitle = task.title || target.taskTitle || "your task";

    if (decision === "revise") {
      const reviseReason = cleanReviseReason(reason);
      if (!reviseReason) {
        throw new ApiError(400, "Revise ki wajah likhna zaroori hai.", "reason-required");
      }
      tx.update(targetRef, {
        status: "revise",
        reviseReason,
        revisedAt: serverTimestamp(admin),
        reviseCount: Math.floor(num(target.reviseCount, 0)) + 1,
        reviewedBy: actorUid,
        updatedAt: serverTimestamp(admin),
      });
      txNotify(
        tx, db, admin, workerUid,
        "Please revise your proof",
        'Please revise your proof: ' + reviseReason + ' ("' + taskTitle +
          '"). Please send your proof again from My submissions.'
      , pushQueue);
      return;
    }

    if (decision === "reject") {
      const workerCount = Math.floor(num(task.workerCount, 0));
      const approvedSoFar = Math.floor(num(task.approvedCount, 0));
      const outstanding = await txOutstandingCount(tx, db, target.taskId, id);
      if (workerCount > 0 && approvedSoFar >= workerCount && outstanding === 0) {
        tx.update(taskRef, { status: "finished", updatedAt: serverTimestamp(admin) });
      }
      tx.update(targetRef, { status: "rejected", ...reviewedFields });
      txNotify(
        tx, db, admin, workerUid,
        "Task submission rejected",
        'Your submission for "' + taskTitle + '" was rejected.'
      , pushQueue);
      return;
    }

    const reward = round2(num(task.reward, num(target.reward, 0)));
    const commission = round2(reward * 0.1);
    const workerCount = Math.floor(num(task.workerCount, 0));
    const approvedCount = Math.floor(num(task.approvedCount, 0)) + 1;
    const outstanding = await txOutstandingCount(tx, db, target.taskId, id);
    const taskClosed = workerCount > 0 && approvedCount >= workerCount && outstanding === 0;

    const userDataByUid = new Map();
    if (caller) userDataByUid.set(actorUid, caller);
    const workerData = workerUid ? await txReadUser(tx, db, userDataByUid, workerUid) : null;
    if (!workerData) throw new ApiError(404, "Worker account not found.");

    let referrerUid = await txResolveReferrerUid(tx, db, workerUid, workerData);
    if (referrerUid) {
      const referrerData = await txReadUser(tx, db, userDataByUid, referrerUid);
      if (!referrerData) referrerUid = null;
    }

    const deltas = new Map();
    addDelta(deltas, workerUid, reward);
    const commissionDue = referrerUid && commission > 0 ? commission : 0;
    if (commissionDue) addDelta(deltas, referrerUid, commissionDue);

    // Reward + referral commission are funded by the ADMIN balance —
    // never the employee's, even when an employee posted the task from
    // a template or approves the submission. Payer is the task owner
    // (createdByAdmin = admin who posted / template owner), else the
    // caller when they are admin, else the first admin account.
    const totalDue = round2(reward + commissionDue);
    if (totalDue > 0) {
      let adminUid = null;
      const ownerUid = typeof task.createdByAdmin === "string"
        ? task.createdByAdmin.trim() : "";
      if (ownerUid) {
        const ownerData = await txReadUser(tx, db, userDataByUid, ownerUid);
        if (ownerData && ownerData.isAdmin === true) adminUid = ownerUid;
      }
      if (!adminUid && caller && caller.isAdmin === true) adminUid = actorUid;
      if (!adminUid) {
        const adminSnap = await tx.get(
          db.collection("users").where("isAdmin", "==", true).limit(1)
        );
        if (!adminSnap.empty) {
          adminUid = adminSnap.docs[0].id;
          userDataByUid.set(adminUid, adminSnap.docs[0].data());
        }
      }
      const adminData = adminUid ? userDataByUid.get(adminUid) : null;
      // Net debit if the admin is also the worker/referrer here.
      const adminNet = round2(-totalDue +
        (adminUid === workerUid ? reward : 0) +
        (adminUid === referrerUid ? commissionDue : 0));
      if (!adminData || num(adminData.mainBalance, 0) + adminNet < 0) {
        throw new ApiError(
          400,
          "Admin balance kam hai — approval ke liye " + money(totalDue) +
            " Admin balance se chahiye. Employee balance se payment nahi hoti.",
          "admin-balance"
        );
      }
      addDelta(deltas, adminUid, -totalDue);
    }

    txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);

    if (referrerUid && commission > 0) {
      tx.set(db.collection("referrals").doc(), {
        referredUid: workerUid,
        referrerUid,
        reward: commission,
        status: "credited",
        kind: "commission",
        taskId: target.taskId,
        submissionId: id,
        createdAt: serverTimestamp(admin),
      });
    }

    const taskUpdate = { approvedCount, updatedAt: serverTimestamp(admin) };
    if (taskClosed) taskUpdate.status = "finished";
    tx.update(taskRef, taskUpdate);
    tx.update(targetRef, { status: "approved", ...reviewedFields });
    txNotify(
      tx, db, admin, workerUid,
      "Task approved",
      'Your submission for "' + taskTitle + '" was approved. ' +
        money(reward) + " added to your balance."
    , pushQueue);
    return;
  }

  // deposit / withdrawal share the pending + member shape.
  if (target.status !== "pending") {
    throw new ApiError(409, "This request has already been reviewed.", "already-reviewed");
  }
  const memberUid = target.uid || "";
  const amount = round2(num(target.amount, NaN));

  if (kind === "deposit") {
    const isGateway =
      Boolean(target.gateway) ||
      target.autoDeposit === true ||
      target.source === "gateway";
    if (isGateway) {
      throw new ApiError(
        400,
        "Gateway deposits are verified automatically and cannot be reviewed manually.",
        "gateway-deposit"
      );
    }
    if (decision === "reject") {
      tx.update(targetRef, { status: "rejected", ...reviewedFields });
      txNotify(
        tx, db, admin, memberUid,
        "Deposit rejected",
        "Your deposit request" +
          (Number.isFinite(amount) ? " of " + money(amount) : "") +
          " was rejected."
      , pushQueue);
      return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new ApiError(400, "Deposit amount is invalid.", "invalid-amount");
    }
    const userDataByUid = new Map();
    const memberData = memberUid ? await txReadUser(tx, db, userDataByUid, memberUid) : null;
    if (!memberData) throw new ApiError(404, "Member account not found.");
    const deltas = new Map();
    addDelta(deltas, memberUid, amount);
    txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);
    tx.update(targetRef, { status: "approved", ...reviewedFields });
    txNotify(
      tx, db, admin, memberUid,
      "Deposit approved",
      money(amount) + " deposit added to your balance."
    , pushQueue);
    return;
  }

  // withdrawal
  if (decision === "reject") {
    tx.update(targetRef, { status: "rejected", ...reviewedFields });
    txNotify(
      tx, db, admin, memberUid,
      "Withdrawal rejected",
      "Your withdrawal request" +
        (Number.isFinite(amount) ? " of " + money(amount) : "") +
        " was rejected. No amount was deducted."
    , pushQueue);
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, "Withdrawal amount is invalid.", "invalid-amount");
  }
  const userDataByUid = new Map();
  const memberData = memberUid ? await txReadUser(tx, db, userDataByUid, memberUid) : null;
  if (!memberData) throw new ApiError(404, "Member account not found.");
  if (num(memberData.mainBalance, 0) < amount) {
    throw new ApiError(
      400,
      "Member balance is not enough for this withdrawal.",
      "insufficient-balance"
    );
  }
  const deltas = new Map();
  addDelta(deltas, memberUid, -amount);
  txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);
  tx.update(targetRef, { status: "approved", ...reviewedFields });
  txNotify(
    tx, db, admin, memberUid,
    "Withdrawal approved",
    "Your withdrawal of " + money(amount) +
      " was approved and will be processed within 7 business days."
  , pushQueue);
}

app.post("/api/staff-review", async (req, res) => {
  const ctx = requireAdmin(res, "Staff review");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  const body = req.body || {};
  const kind = body.kind;
  const id = isNonEmptyString(body.id) ? body.id.trim() : "";
  const decision = body.decision;
  const collections = {
    submission: "task_submissions",
    deposit: "deposits",
    withdrawal: "withdraws",
  };
  const reason = cleanReviseReason(body.reason);
  if (!collections[kind] || !id || !["approve", "reject", "revise"].includes(decision) ||
      (decision === "revise" && (kind !== "submission" || !reason))) {
    return res.status(400).json({
      ok: false,
      error:
        'Expected { kind: "submission" | "deposit" | "withdrawal", id, ' +
        'decision: "approve" | "reject" | "revise" (revise sirf submission, reason zaroori) }.',
    });
  }

  try {
    const pushQueue = [];
    await db.runTransaction((tx) =>
      staffReviewTx(tx, admin, db, { kind, id, decision, reason, actorUid: uid, pushQueue })
    );
    await flushPushQueue(admin, db, pushQueue);
    return res.json({ ok: true, kind, decision, id });
  } catch (err) {
    return sendApiError(res, err, "staff-review");
  }
});

// ---------------------------------------------------------------------------
// Employee posts from Admin templates (read-only).
// Employee Admin view lists ADMIN templates only (kind "admin", owner is
// an admin user) and can post a task exactly as the template says — no
// field editing, no template create/edit/delete. Values are copied
// server-side from the template document, never from the client. The
// posted task is a normal admin task (postedBy "", createdByAdmin =
// template owner, no hold/fee), so submissions land in the staff review
// queues and approval pays like any admin task. postedByEmployeeUid
// records which employee posted it (admin visibility only).
// ---------------------------------------------------------------------------

const TEMPLATE_CATEGORY_ALIASES = {
  "app-signup": "sign-up", "app signup": "sign-up", "app sign up": "sign-up",
  "sign up": "sign-up",
  signup: "sign-up", "sign-up": "sign-up",
  "app install": "app-install", "app-install": "app-install",
  cashback: "cashback",
  "social media": "social-media", "social-media": "social-media",
  other: "other",
};
function templateCategory(value) {
  return TEMPLATE_CATEGORY_ALIASES[String(value || "").trim().toLowerCase()] || "other";
}

// Sanitize + validate an admin template into task fields (admin rules:
// reward $0–$55, workers 1–10000, Max Pos 1, auto-approve 1–7 days).
// Throws ApiError when the template cannot be posted as-is.
function adminTemplateFields(tpl) {
  const title = typeof tpl.title === "string" ? tpl.title.trim().slice(0, 200) : "";
  if (!title) throw new ApiError(400, "Template ka title khaali hai — admin se theek karwao.");
  const workers = Math.floor(num(tpl.workerCount, 0));
  if (!(workers >= 1 && workers <= 10000)) {
    throw new ApiError(400, "Template ke workers 1–10000 mein nahi hain — admin se theek karwao.");
  }
  const reward = round2(num(tpl.reward, NaN));
  if (!(reward >= 0 && reward <= 55)) {
    throw new ApiError(400, "Template ka reward $0–$55 mein nahi hai — admin se theek karwao.");
  }
  const autoDaysRaw = Math.floor(num(tpl.autoApproveDays, 7));
  const autoApproveDays = autoDaysRaw >= 1 && autoDaysRaw <= 7 ? autoDaysRaw : 7;
  const steps = (Array.isArray(tpl.taskSteps) ? tpl.taskSteps : [])
    .map((s) => String(s || "").trim().slice(0, 1000)).filter(Boolean).slice(0, 10);
  const proofs = (Array.isArray(tpl.proofs) ? tpl.proofs : []).slice(0, 10).map((p, i) => ({
    label: String((p && p.label) || "").trim().slice(0, 500) || ("Proof " + (i + 1)),
    type: p && p.type === "text" ? "text" : "screenshot",
    required: !p || p.required !== false,
  }));
  if (!proofs.length) proofs.push({ label: "Proof 1", type: "screenshot", required: true });
  return {
    title,
    description: "", // Detail field removed — stored template detail ignored
    category: templateCategory(tpl.category),
    taskSteps: steps,
    proofs,
    workerCount: workers,
    reward,
    maxPos: 1,
    autoApproveDays,
  };
}

// Caller must be admin or employee. Returns the caller user data.
async function requireStaffCaller(db, uid) {
  const snap = await db.collection("users").doc(uid).get();
  const caller = snap.exists ? snap.data() : null;
  if (!caller || (caller.isAdmin !== true && caller.isEmployee !== true)) {
    throw new ApiError(403, "Sirf admin ya employee ye kar sakta hai.");
  }
  return caller;
}

// GET /api/employee/admin-templates — admin templates, read-only list.
app.get("/api/employee/admin-templates", async (req, res) => {
  const ctx = requireAdmin(res, "Admin templates");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    await requireStaffCaller(db, uid);
    const snap = await db.collection("job_templates")
      .where("kind", "==", "admin").limit(200).get();
    const ownerIds = [...new Set(snap.docs
      .map((d) => (d.data() || {}).ownerUid).filter(isNonEmptyString))];
    const owners = new Map();
    await Promise.all(ownerIds.map(async (ownerUid) => {
      const userSnap = await db.collection("users").doc(ownerUid).get();
      owners.set(ownerUid, userSnap.exists ? userSnap.data() : null);
    }));
    const templates = [];
    snap.docs.forEach((doc) => {
      const tpl = doc.data() || {};
      const owner = owners.get(tpl.ownerUid);
      if (!owner || owner.isAdmin !== true) return; // admin templates only
      let fields;
      try { fields = adminTemplateFields(tpl); } catch (err) { return; }
      templates.push({
        id: doc.id,
        ...fields,
        updatedAt: tsMillis(tpl.updatedAt) || tsMillis(tpl.createdAt) || null,
      });
    });
    templates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return res.json({ ok: true, templates });
  } catch (err) {
    return sendApiError(res, err, "employee admin-templates");
  }
});

// POST /api/employee/post-template  Body: { templateId }
// Posts the admin template exactly as-is. Any other client fields are
// ignored — reward/workers/title always come from the template doc.
app.post("/api/employee/post-template", async (req, res) => {
  const ctx = requireAdmin(res, "Post from template");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const templateId = isNonEmptyString((req.body || {}).templateId)
    ? req.body.templateId.trim() : "";
  if (!templateId) {
    return res.status(400).json({ ok: false, error: "Expected { templateId }." });
  }
  try {
    const taskRef = db.collection("tasks").doc();
    const result = await db.runTransaction(async (tx) => {
      const callerSnap = await tx.get(db.collection("users").doc(uid));
      const caller = callerSnap.exists ? callerSnap.data() : null;
      if (!caller || (caller.isAdmin !== true && caller.isEmployee !== true)) {
        throw new ApiError(403, "Sirf admin ya employee ye kar sakta hai.");
      }
      const tplSnap = await tx.get(db.collection("job_templates").doc(templateId));
      if (!tplSnap.exists) throw new ApiError(404, "Template nahi mila.");
      const tpl = tplSnap.data() || {};
      if (tpl.kind !== "admin" || !isNonEmptyString(tpl.ownerUid)) {
        throw new ApiError(403, "Ye admin template nahi hai.");
      }
      const ownerSnap = await tx.get(db.collection("users").doc(tpl.ownerUid));
      const owner = ownerSnap.exists ? ownerSnap.data() : null;
      if (!owner || owner.isAdmin !== true) {
        throw new ApiError(403, "Ye template kisi admin ka nahi hai.");
      }
      const fields = adminTemplateFields(tpl);
      tx.set(taskRef, {
        ...fields,
        postedBy: "",
        createdByAdmin: tpl.ownerUid,
        postedByEmployeeUid: caller.isAdmin === true ? "" : uid,
        templateId,
        status: "active",
        escrowHeld: 0,
        commissionHold: 0,
        platformFee: 0,
        approvedCount: 0,
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      });
      if (caller.isAdmin !== true) {
        txNotify(
          tx, db, admin, tpl.ownerUid,
          "Employee ne task post kiya",
          'Employee ne template se task post kiya: "' + fields.title + '" (' +
            money(fields.reward) + " × " + fields.workerCount + " workers)."
        );
      }
      return { title: fields.title, reward: fields.reward, workerCount: fields.workerCount };
    });
    await notifyFollowersOfTask(admin, db, taskRef.id);
    return res.json({ ok: true, taskId: taskRef.id, ...result });
  } catch (err) {
    return sendApiError(res, err, "employee post-template");
  }
});

// ---------------------------------------------------------------------------
// Phase 3: gateways (Binance Pay / Easypaisa), USDT on-chain, FCM push,
// auto-approve sweep. All secrets env-only (see .env.example). Money is
// credited only after the server itself confirms payment with the gateway
// or on-chain; amounts always come from the recorded deposit / settings,
// never from the client claim alone.
// ---------------------------------------------------------------------------

function envBool(name) {
  return /^(1|true|yes)$/i.test(String(process.env[name] || "").trim());
}

function binancePayConfigured() {
  return Boolean(process.env.BINANCE_PAY_API_KEY && process.env.BINANCE_PAY_API_SECRET);
}

function easypaisaConfigured() {
  return Boolean(
    process.env.EASYPAISA_STORE_ID &&
      process.env.EASYPAISA_USERNAME &&
      process.env.EASYPAISA_PASSWORD &&
      process.env.EASYPAISA_HASH_KEY
  );
}

async function readSettings(db) {
  const snap = await db.collection("settings").doc("app").get();
  return snap.exists ? snap.data() : {};
}

// fetch with timeout; returns { status, json } (json null when unparsable).
async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (err) {
      json = null;
    }
    return { status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

// Unique merchant order id, alphanumeric, <= 32 chars (Binance limit).
function newMerchantTradeNo(testMode) {
  return (
    (testMode ? "TEST" : "GE") +
    Date.now().toString(36).toUpperCase() +
    crypto.randomBytes(5).toString("hex").toUpperCase()
  ).slice(0, 32);
}

// ---------------------------------------------------------------------------
// FCM push (best-effort; never throws into a money flow)
// ---------------------------------------------------------------------------

// entries: [{ uid, token }]. Returns { sent, failed }. Invalid tokens are
// cleared from the user document so they are not retried forever.
async function sendPushToTokens(admin, db, entries, title, message) {
  const valid = (entries || []).filter((e) => e && isNonEmptyString(e.token));
  if (!valid.length) return { sent: 0, failed: 0 };
  let sent = 0;
  let failed = 0;
  try {
    const messaging = admin.messaging();
    for (let i = 0; i < valid.length; i += 500) {
      const chunk = valid.slice(i, i + 500);
      const result = await messaging.sendEachForMulticast({
        tokens: chunk.map((e) => e.token),
        notification: { title, body: message },
        data: { title, message },
      });
      sent += result.successCount;
      failed += result.failureCount;
      const clears = [];
      result.responses.forEach((r, idx) => {
        const code = r.error && r.error.code;
        if (
          !r.success &&
          chunk[idx].uid &&
          (code === "messaging/registration-token-not-registered" ||
            code === "messaging/invalid-registration-token")
        ) {
          clears.push(
            db
              .collection("users")
              .doc(chunk[idx].uid)
              .update({ fcmToken: "" })
              .catch(() => {})
          );
        }
      });
      await Promise.all(clears);
    }
  } catch (err) {
    console.error("push send failed (best-effort, ignored):", err.message);
    failed += valid.length - sent;
  }
  return { sent, failed };
}

async function sendPushToUser(admin, db, uid, title, message) {
  try {
    if (!uid) return { sent: 0, failed: 0 };
    const snap = await db.collection("users").doc(uid).get();
    const token = snap.exists ? snap.data().fcmToken : "";
    if (!isNonEmptyString(token)) return { sent: 0, failed: 0 };
    return await sendPushToTokens(admin, db, [{ uid, token }], title, message);
  } catch (err) {
    console.error("push to user failed (best-effort, ignored):", err.message);
    return { sent: 0, failed: 1 };
  }
}

// Flush notifications collected during a transaction as FCM pushes.
async function flushPushQueue(admin, db, pushQueue) {
  if (!Array.isArray(pushQueue) || !pushQueue.length) return;
  for (const item of pushQueue) {
    await sendPushToUser(admin, db, item.uid, item.title, item.message);
  }
}

// ---------------------------------------------------------------------------
// Referral list screenshots (Admin uploads, Employee views)
//
// Third-party apps (e.g. HiFami) have no public API for their referral
// list, so the admin uploads a screenshot of that list daily and the
// employee checks task-proof usernames against it inside the app —
// nobody shares a third-party password. Screenshots are compressed
// client-side to a JPEG data URL (same fileToDataUrl pattern as proof
// screenshots, <950k chars so the doc fits Firestore limits) and live
// in the server-only referral_list_screenshots collection, accessed
// via firebase-admin only, so no Firestore Rules republish is needed
// and regular users can never read them. Admin: upload + delete own
// uploads. Employee: view only. Everyone else: 403.
// ---------------------------------------------------------------------------

async function requireStaff(db, uid) {
  const snap = await db.collection("users").doc(uid).get();
  const user = snap.exists ? snap.data() : null;
  if (!user || (user.isAdmin !== true && user.isEmployee !== true)) {
    throw new ApiError(403, "Ye page sirf admin/employee ke liye hai.", "staff-only");
  }
  return user;
}
function referralListDocOut(doc, uid) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    title: typeof d.title === "string" ? d.title : "",
    imageUrl: typeof d.imageUrl === "string" ? d.imageUrl : "",
    createdAt: tsMillis(d.createdAt) || null,
    canDelete: d.uploadedBy === uid,
  };
}

// GET /api/referral-list — newest 30 screenshots, admin/employee only.
app.get("/api/referral-list", async (req, res) => {
  const ctx = requireAdmin(res, "Referral list");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    await requireStaff(db, uid);
    const snap = await db.collection("referral_list_screenshots")
      .orderBy("createdAt", "desc").limit(30).get();
    return res.json({ ok: true, items: snap.docs.map((d) => referralListDocOut(d, uid)) });
  } catch (err) {
    return sendApiError(res, err, "referral list");
  }
});

// POST /api/referral-list/upload — admin only. Body: { title?, imageUrl }
// imageUrl is the compressed screenshot data URL from the client.
app.post("/api/referral-list/upload", async (req, res) => {
  const ctx = requireAdmin(res, "Referral list");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    const caller = await requireStaff(db, uid);
    if (caller.isAdmin !== true) {
      throw new ApiError(403, "Sirf admin screenshot upload kar sakta hai.", "admin-only");
    }
    const title = cleanText(req.body && req.body.title, 120);
    const imageUrl = typeof (req.body && req.body.imageUrl) === "string"
      ? req.body.imageUrl.trim() : "";
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(imageUrl)) {
      throw new ApiError(400, "Screenshot image choose karo.");
    }
    if (imageUrl.length > 950000) {
      throw new ApiError(400, "Screenshot bohat bara hai — chhoti image try karo.");
    }
    const ref = db.collection("referral_list_screenshots").doc();
    await ref.set({
      title,
      imageUrl,
      uploadedBy: uid,
      createdAt: serverTimestamp(admin),
    });
    const saved = await ref.get();
    return res.json({ ok: true, item: referralListDocOut(saved, uid) });
  } catch (err) {
    return sendApiError(res, err, "referral list upload");
  }
});

// POST /api/referral-list/delete — admin only, own uploads only.
// Body: { id }
app.post("/api/referral-list/delete", async (req, res) => {
  const ctx = requireAdmin(res, "Referral list");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    const caller = await requireStaff(db, uid);
    if (caller.isAdmin !== true) {
      throw new ApiError(403, "Sirf admin screenshot delete kar sakta hai.", "admin-only");
    }
    const id = cleanText(req.body && req.body.id, 200);
    if (!id) throw new ApiError(400, "Screenshot choose karo.");
    const ref = db.collection("referral_list_screenshots").doc(id);
    const snap = await ref.get();
    if (!snap.exists) throw new ApiError(404, "Screenshot nahi mila.");
    if ((snap.data() || {}).uploadedBy !== uid) {
      throw new ApiError(403, "Sirf apna upload kiya screenshot delete kar sakte ho.", "not-owner");
    }
    await ref.delete();
    return res.json({ ok: true });
  } catch (err) {
    return sendApiError(res, err, "referral list delete");
  }
});

// ---------------------------------------------------------------------------
// Store + cashback (in-app products + external shops)
//
// All store data lives in server-only collections (store_products,
// store_shops, store_orders, cashback_claims) accessed via firebase-admin,
// so no Firestore Rules republish is needed. Buy: price debited from
// mainBalance in a transaction, order pending; cashback credited ONLY on
// admin approval; reject refunds full price + restores stock. External
// shop claim: server computes cashback from shop % (client amount is the
// order total only, capped); admin approval credits. Every review is
// idempotent: non-pending records are never paid/refunded twice.
// ---------------------------------------------------------------------------

const STORE_CATEGORIES = ["mobile", "fashion", "home", "electronics", "other"];
const STORE_MAX_CLAIM_AMOUNT = 10000;

function storeCategory(value) {
  const c = String(value || "").trim().toLowerCase();
  return STORE_CATEGORIES.includes(c) ? c : null;
}
function cashbackFor(amount, pct) {
  return round2((round2(amount) * Number(pct || 0)) / 100);
}
function validHttpsUrl(value, maxLen) {
  if (!isNonEmptyString(value) || value.trim().length > (maxLen || 500)) return false;
  try {
    return new URL(value.trim()).protocol === "https:";
  } catch (err) {
    return false;
  }
}
function cleanText(value, maxLen) {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}
function tsMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value === "number") return value;
  if (value.seconds) return value.seconds * 1000;
  const t = Date.parse(value);
  return isNaN(t) ? 0 : t;
}
function storeDocOut(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    ...d,
    createdAt: tsMillis(d.createdAt) || null,
    updatedAt: tsMillis(d.updatedAt) || null,
    reviewedAt: tsMillis(d.reviewedAt) || null,
  };
}
async function requireStoreAdmin(db, uid) {
  const snap = await db.collection("users").doc(uid).get();
  if (!snap.exists || snap.data().isAdmin !== true) {
    throw new ApiError(403, "Sirf admin ye kar sakta hai.", "admin-only");
  }
  return snap.data();
}
function validateProductBody(body) {
  const name = cleanText(body && body.name, 120);
  const price = round2(Number(body && body.price));
  const cashbackPct = Number(body && body.cashbackPct);
  const category = storeCategory(body && body.category);
  const imageUrl = cleanText(body && body.imageUrl, 500);
  const description = cleanText(body && body.description, 1000);
  let stock = null;
  if (body && body.stock !== null && body.stock !== undefined && body.stock !== "") {
    stock = Number(body.stock);
    if (!Number.isInteger(stock) || stock < 0 || stock > 1000000) {
      throw new ApiError(400, "Stock sahi likho (0 ya zyada, ya khaali = unlimited).");
    }
  }
  if (!name) throw new ApiError(400, "Product ka naam likho.");
  if (!(price > 0) || price > 100000) throw new ApiError(400, "Price $0 se zyada likho.");
  if (!Number.isFinite(cashbackPct) || cashbackPct < 0 || cashbackPct > 100) {
    throw new ApiError(400, "Cashback % 0 se 100 ke darmiyan likho.");
  }
  if (!category) throw new ApiError(400, "Category choose karo.");
  if (imageUrl && !validHttpsUrl(imageUrl)) {
    throw new ApiError(400, "Image URL https:// se shuru hona chahiye, ya khaali chhor do.");
  }
  return {
    name, price, cashbackPct: round2(cashbackPct), category, imageUrl,
    description, stock, active: !(body && body.active === false),
  };
}
function validateShopBody(body) {
  const name = cleanText(body && body.name, 120);
  const url = cleanText(body && body.url, 500);
  const cashbackPct = Number(body && body.cashbackPct);
  const category = storeCategory(body && body.category);
  const imageUrl = cleanText(body && body.imageUrl, 500);
  if (!name) throw new ApiError(400, "Shop ka naam likho.");
  if (!validHttpsUrl(url)) throw new ApiError(400, "Shop link https:// wala sahi link likho.");
  if (!Number.isFinite(cashbackPct) || cashbackPct < 0 || cashbackPct > 100) {
    throw new ApiError(400, "Cashback % 0 se 100 ke darmiyan likho.");
  }
  if (!category) throw new ApiError(400, "Category choose karo.");
  if (imageUrl && !validHttpsUrl(imageUrl)) {
    throw new ApiError(400, "Logo URL https:// se shuru hona chahiye, ya khaali chhor do.");
  }
  return {
    name, url, cashbackPct: round2(cashbackPct), category, imageUrl,
    active: !(body && body.active === false),
  };
}

// GET /api/poster-profile?taskId=<id> — public poster info box for the
// task submit page (SproutGigs-style): display name, member-since and
// aggregate review stats across the poster's tasks. Aggregate only —
// email, balance and other private user fields are never returned.
// Admin tasks (postedBy "") show the admin user's real display name
// (createdByAdmin), falling back to "Admin" only when no name is
// stored; stats cover admin tasks. Employee-posted tasks
// (postedByEmployeeUid set) instead show that employee's name,
// member-since and stats across the tasks they posted.
app.get("/api/poster-profile", async (req, res) => {
  const ctx = requireAdmin(res, "Poster profile");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const taskId = String(req.query.taskId || "").trim();
  if (!taskId) return res.status(400).json({ ok: false, error: "Missing taskId." });
  try {
    const taskSnap = await db.collection("tasks").doc(taskId).get();
    if (!taskSnap.exists) {
      return res.status(404).json({ ok: false, error: "Task not found." });
    }
    const task = taskSnap.data() || {};
    const posterUid = typeof task.postedBy === "string" ? task.postedBy : "";
    const isAdminTask = !posterUid;
    const employeeUid = isNonEmptyString(task.postedByEmployeeUid)
      ? task.postedByEmployeeUid.trim() : "";
    const profileUid = employeeUid || posterUid ||
      (typeof task.createdByAdmin === "string" ? task.createdByAdmin : "");

    let name = employeeUid ? "Employee" : isAdminTask ? "Admin" : "Poster";
    let memberSince = null;
    if (profileUid) {
      const userSnap = await db.collection("users").doc(profileUid).get();
      if (userSnap.exists) {
        const user = userSnap.data() || {};
        if (isNonEmptyString(user.name)) {
          // Never show an email address as the display name.
          name = user.name.trim().split("@")[0].slice(0, 60) || name;
        }
        memberSince = tsMillis(user.createdAt) || null;
      }
    }

    // Reviewed submissions across this poster's tasks. Submissions carry
    // posterUid ("" for admin tasks); older ones may not, so also match
    // by the poster's task ids and dedupe by submission id. For an
    // employee-posted task the stats cover only tasks that employee
    // posted (matched by postedByEmployeeUid + task ids) — posterUid ""
    // would pull in every admin task, so that query is skipped there.
    const tasksSnap = employeeUid
      ? await db.collection("tasks")
        .where("postedByEmployeeUid", "==", employeeUid).limit(200).get()
      : await db.collection("tasks")
        .where("postedBy", "==", posterUid).limit(200).get();
    const taskIds = tasksSnap.docs.map((d) => d.id);
    if (!taskIds.includes(taskId)) taskIds.push(taskId);
    const queries = employeeUid ? [] : [
      db.collection("task_submissions").where("posterUid", "==", posterUid).limit(1000).get(),
    ];
    for (let i = 0; i < taskIds.length; i += 30) {
      queries.push(db.collection("task_submissions")
        .where("taskId", "in", taskIds.slice(i, i + 30)).limit(1000).get());
    }
    const snaps = await Promise.all(queries);
    const byId = new Map();
    snaps.forEach((snap) => snap.docs.forEach((d) => byId.set(d.id, d.data() || {})));
    let approvedCount = 0;
    let reviewedCount = 0;
    byId.forEach((s) => {
      const status = String(s.status || "").toLowerCase();
      if (status === "approved") { approvedCount++; reviewedCount++; }
      else if (status === "rejected") { reviewedCount++; }
    });

    return res.json({
      ok: true,
      poster: {
        name,
        isAdmin: isAdminTask,
        isEmployeePosted: Boolean(employeeUid),
        memberSince,
        approvedCount,
        reviewedCount,
        approvalRate: reviewedCount
          ? Math.round((approvedCount / reviewedCount) * 100)
          : null,
      },
    });
  } catch (err) {
    return sendApiError(res, err, "poster profile");
  }
});

// Level rules (own profile page, SproutGigs-style): based on Satisfied
// tasks as freelancer / Tasks Paid as buyer-poster. Transparent and
// shown on the profile page with a next-level hint.
const PROFILE_LEVEL_THRESHOLDS = [0, 10, 50, 200, 1000, 5000];
const PROFILE_LEVEL_NAMES = ["starter", "starter", "starter", "pro", "expert", "master"];
function profileLevel(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  let level = 0;
  PROFILE_LEVEL_THRESHOLDS.forEach((t, i) => { if (n >= t) level = i; });
  const nextAt = level + 1 < PROFILE_LEVEL_THRESHOLDS.length
    ? PROFILE_LEVEL_THRESHOLDS[level + 1] : null;
  return {
    level,
    label: "LEVEL " + level + " < " + PROFILE_LEVEL_NAMES[level] + " >",
    nextAt,
    remaining: nextAt == null ? 0 : Math.max(0, nextAt - n),
  };
}

// GET /api/my-profile — own profile page stats only. The uid always
// comes from the caller's ID token (never a query param), so nobody
// can read another member's profile, email or balance here. Referral
// code is deliberately not returned (it lives on the Team page only).
app.get("/api/my-profile", async (req, res) => {
  const ctx = requireAdmin(res, "Profile");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    const userSnap = await db.collection("users").doc(uid).get();
    const user = userSnap.exists ? (userSnap.data() || {}) : {};

    // Freelancer side: submissions I made as a worker.
    const mySubsSnap = await db.collection("task_submissions")
      .where("uid", "==", uid).limit(5000).get();
    const freelancer = {
      tasksDone: 0, satisfied: 0, notSatisfied: 0, pendingRating: 0,
      needsRevise: 0, earned: 0,
    };
    mySubsSnap.docs.forEach((d) => {
      const s = d.data() || {};
      const status = String(s.status || "").toLowerCase();
      freelancer.tasksDone++;
      if (status === "approved") {
        freelancer.satisfied++;
        freelancer.earned = round2(freelancer.earned + num(s.reward, 0));
      } else if (status === "rejected") freelancer.notSatisfied++;
      else if (status === "revise") freelancer.needsRevise++;
      else freelancer.pendingRating++;
    });
    freelancer.earnedPerTask = freelancer.satisfied
      ? round2(freelancer.earned / freelancer.satisfied) : 0;
    freelancer.level = profileLevel(freelancer.satisfied);

    // Buyer/poster side: tasks I posted as poster, as admin, or as an
    // employee from an admin template (deduped by task id).
    const taskQueries = ["postedBy", "createdByAdmin", "postedByEmployeeUid"]
      .map((field) => db.collection("tasks").where(field, "==", uid).limit(1000).get());
    const taskSnaps = await Promise.all(taskQueries);
    const myTasks = new Map();
    taskSnaps.forEach((snap) => snap.docs.forEach((d) => myTasks.set(d.id, d.data() || {})));
    const buyer = {
      jobsStarted: myTasks.size, tasksPaid: 0, totalPaid: 0,
      jobsFinished: 0, satisfied: 0, notSatisfied: 0,
    };
    myTasks.forEach((t) => {
      const status = String(t.status || "").toLowerCase();
      if (["finished", "completed", "closed"].includes(status)) buyer.jobsFinished++;
    });
    // Submissions on my tasks: posterUid match (poster tasks) plus
    // taskId chunks (admin/employee tasks carry posterUid "").
    const taskIds = Array.from(myTasks.keys());
    const subQueries = [
      db.collection("task_submissions").where("posterUid", "==", uid).limit(5000).get(),
    ];
    for (let i = 0; i < taskIds.length; i += 30) {
      subQueries.push(db.collection("task_submissions")
        .where("taskId", "in", taskIds.slice(i, i + 30)).limit(5000).get());
    }
    const subSnaps = await Promise.all(subQueries);
    const seenSubs = new Set();
    subSnaps.forEach((snap) => snap.docs.forEach((d) => {
      if (seenSubs.has(d.id)) return;
      seenSubs.add(d.id);
      const s = d.data() || {};
      // Only count submissions that belong to my tasks (posterUid match
      // alone could include a stale record for a deleted task).
      if (s.taskId && taskIds.length && !myTasks.has(s.taskId) &&
          String(s.posterUid || "") !== uid) return;
      const status = String(s.status || "").toLowerCase();
      if (status === "approved") {
        buyer.satisfied++;
        buyer.tasksPaid++;
        const task = myTasks.get(s.taskId) || {};
        buyer.totalPaid = round2(buyer.totalPaid + num(s.reward, num(task.reward, 0)));
      } else if (status === "rejected") buyer.notSatisfied++;
    }));
    const reviewed = buyer.satisfied + buyer.notSatisfied;
    buyer.avgPayment = buyer.tasksPaid ? round2(buyer.totalPaid / buyer.tasksPaid) : 0;
    buyer.satisfiedPct = reviewed
      ? Math.round((buyer.satisfied / reviewed) * 10000) / 100 : null;
    buyer.level = profileLevel(buyer.tasksPaid);

    // Upgrade status: own upgrade record (earliest approved one wins for
    // the date/fee shown). Status itself stays the users-doc flag.
    // Cashback status: own store orders + shop claims, same totals the
    // Wallet Cashback Earnings card shows (approved = earned).
    const [upgradesSnap, ordersSnap, claimsSnap] = await Promise.all([
      db.collection("upgrades").where("uid", "==", uid).limit(50).get(),
      db.collection("store_orders").where("uid", "==", uid).limit(1000).get(),
      db.collection("cashback_claims").where("uid", "==", uid).limit(1000).get(),
    ]);
    let upgradeRecord = null;
    upgradesSnap.docs.forEach((d) => {
      const r = d.data() || {};
      const at = tsMillis(r.createdAt) || 0;
      if (!upgradeRecord || (at && at < upgradeRecord.at)) {
        upgradeRecord = { at, amount: num(r.amount, 0) };
      }
    });
    const upgrade = {
      upgraded: user.upgradeStatus === true,
      date: upgradeRecord && upgradeRecord.at ? upgradeRecord.at : null,
      fee: upgradeRecord && upgradeRecord.amount > 0
        ? round2(upgradeRecord.amount) : null,
    };
    const cashback = { earned: 0, pending: 0, approvedCount: 0, pendingCount: 0 };
    [ordersSnap, claimsSnap].forEach((snap) => snap.docs.forEach((d) => {
      const x = d.data() || {};
      const status = String(x.status || "").toLowerCase();
      if (status === "approved") {
        cashback.earned = round2(cashback.earned + num(x.cashback, 0));
        cashback.approvedCount++;
      } else if (status === "pending") {
        cashback.pending = round2(cashback.pending + num(x.cashback, 0));
        cashback.pendingCount++;
      }
    }));

    return res.json({
      ok: true,
      profile: {
        name: isNonEmptyString(user.name) ? user.name.trim().slice(0, 80) : "",
        email: isNonEmptyString(user.email) ? user.email.trim() : "",
        memberSince: tsMillis(user.createdAt) || null,
        isAdmin: user.isAdmin === true,
        isEmployee: user.isEmployee === true,
        upgraded: user.upgradeStatus === true,
        upgrade,
        cashback,
        freelancer,
        buyer,
      },
    });
  } catch (err) {
    return sendApiError(res, err, "my profile");
  }
});

// ---------------------------------------------------------------------------
// Report / Hide / Block / Follow on the task submit page (SproutGigs-style)
//
// Per-user preferences live in the server-only user_task_prefs collection
// (one doc per uid: hiddenTaskIds, blockedPosterUids, followedPosterUids)
// and job reports in server-only job_reports, both accessed via
// firebase-admin only — no Firestore Rules republish, no email exposure.
// Poster identity = postedBy (poster task), else postedByEmployeeUid
// (employee-posted admin task), else createdByAdmin — the same identity
// whose name the poster profile box shows. Followers get an in-app
// notification when that poster posts a new task (poster post, admin
// post and employee template post all funnel into notifyFollowersOfTask;
// the followersNotifiedAt flag on the task makes it once-only).
// ---------------------------------------------------------------------------

function posterIdentityOf(task) {
  const t = task || {};
  if (isNonEmptyString(t.postedBy)) return t.postedBy.trim();
  if (isNonEmptyString(t.postedByEmployeeUid)) return t.postedByEmployeeUid.trim();
  if (isNonEmptyString(t.createdByAdmin)) return t.createdByAdmin.trim();
  return "";
}
function prefsOut(data) {
  const d = data || {};
  const arr = (v) => (Array.isArray(v) ? v.filter(isNonEmptyString) : []);
  return {
    hiddenTaskIds: arr(d.hiddenTaskIds),
    blockedPosterUids: arr(d.blockedPosterUids),
    followedPosterUids: arr(d.followedPosterUids),
  };
}
async function displayNameOf(db, uid, fallback) {
  if (!uid) return fallback || "";
  const snap = await db.collection("users").doc(uid).get();
  const user = snap.exists ? (snap.data() || {}) : {};
  if (isNonEmptyString(user.name)) {
    // Never show an email address as the display name.
    return user.name.trim().split("@")[0].slice(0, 60) || fallback || "";
  }
  return fallback || "";
}

// Notify followers of the task's poster about the new task. Once-only
// per task (followersNotifiedAt claimed in a transaction first), skips
// the poster themself, best-effort: never throws into a posting flow.
async function notifyFollowersOfTask(admin, db, taskId) {
  try {
    const taskRef = db.collection("tasks").doc(taskId);
    const claimed = await db.runTransaction(async (tx) => {
      const snap = await tx.get(taskRef);
      if (!snap.exists) return null;
      const task = snap.data() || {};
      if (task.followersNotifiedAt) return null;
      tx.update(taskRef, { followersNotifiedAt: serverTimestamp(admin) });
      return task;
    });
    if (!claimed) return { notified: 0 };
    const identity = posterIdentityOf(claimed);
    if (!identity) return { notified: 0 };
    const prefsSnap = await db.collection("user_task_prefs")
      .where("followedPosterUids", "array-contains", identity).limit(500).get();
    const followerUids = prefsSnap.docs.map((d) => d.id).filter((u) => u !== identity);
    if (!followerUids.length) return { notified: 0 };
    const posterName = await displayNameOf(db, identity, "Poster");
    const title = "New task from " + posterName;
    const message = '"' + String(claimed.title || "Task").slice(0, 120) +
      '" — ' + money(claimed.reward) + " per worker. Open Tasks to submit your proof.";
    const batch = db.batch();
    followerUids.forEach((uid) => {
      batch.set(db.collection("notifications").doc(), {
        uid, title, message, read: false, createdAt: serverTimestamp(admin),
      });
    });
    await batch.commit();
    return { notified: followerUids.length };
  } catch (err) {
    console.error("notify followers failed (best-effort, ignored):", err.message);
    return { notified: 0 };
  }
}

// GET /api/task-prefs — my hidden tasks / blocked posters / followed posters.
app.get("/api/task-prefs", async (req, res) => {
  const ctx = requireAdmin(res, "Task preferences");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    const snap = await db.collection("user_task_prefs").doc(uid).get();
    return res.json({ ok: true, prefs: prefsOut(snap.exists ? snap.data() : null) });
  } catch (err) {
    return sendApiError(res, err, "task prefs");
  }
});

// POST /api/task-prefs/toggle  Body: { kind: "hide"|"block"|"follow", taskId, on }
// The poster identity is resolved server-side from the task doc; the
// client never sends a uid. Cannot block/follow yourself.
app.post("/api/task-prefs/toggle", async (req, res) => {
  const ctx = requireAdmin(res, "Task preferences");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const kind = String((req.body || {}).kind || "");
  const taskId = cleanText((req.body || {}).taskId, 200);
  const on = (req.body || {}).on === true;
  if (!["hide", "block", "follow"].includes(kind) || !taskId) {
    return res.status(400).json({ ok: false, error: "Expected { kind, taskId, on }." });
  }
  try {
    const taskSnap = await db.collection("tasks").doc(taskId).get();
    if (!taskSnap.exists) throw new ApiError(404, "Task not found.");
    const identity = posterIdentityOf(taskSnap.data());
    if (kind !== "hide") {
      if (!identity) throw new ApiError(400, "This task has no poster to " + kind + ".");
      if (identity === uid) {
        throw new ApiError(400, kind === "block"
          ? "You cannot block yourself." : "You cannot follow yourself.");
      }
    }
    const field = kind === "hide" ? "hiddenTaskIds"
      : kind === "block" ? "blockedPosterUids" : "followedPosterUids";
    const value = kind === "hide" ? taskId : identity;
    const ref = db.collection("user_task_prefs").doc(uid);
    const prefs = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = prefsOut(snap.exists ? snap.data() : null);
      const list = current[field].filter((v) => v !== value);
      if (on) list.push(value);
      current[field] = list.slice(-500);
      tx.set(ref, { ...current, updatedAt: serverTimestamp(admin) }, { merge: true });
      return current;
    });
    return res.json({ ok: true, prefs });
  } catch (err) {
    return sendApiError(res, err, "task prefs toggle");
  }
});

// POST /api/job-report  Body: { taskId, reason } — report a job to admin.
// One open report per reporter per task (repeat taps return the same one).
app.post("/api/job-report", async (req, res) => {
  const ctx = requireAdmin(res, "Job report");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const taskId = cleanText((req.body || {}).taskId, 200);
  const reason = cleanText((req.body || {}).reason, 500);
  if (!taskId) return res.status(400).json({ ok: false, error: "Missing taskId." });
  if (!reason) return res.status(400).json({ ok: false, error: "Please write the reason for the report." });
  try {
    const taskSnap = await db.collection("tasks").doc(taskId).get();
    if (!taskSnap.exists) throw new ApiError(404, "Task not found.");
    const task = taskSnap.data() || {};
    const existing = await db.collection("job_reports")
      .where("reporterUid", "==", uid).where("taskId", "==", taskId).limit(20).get();
    const open = existing.docs.find((d) => (d.data() || {}).status === "open");
    if (open) return res.json({ ok: true, reportId: open.id, alreadyReported: true });
    const identity = posterIdentityOf(task);
    const [posterName, reporterName] = await Promise.all([
      displayNameOf(db, identity, task.postedBy ? "Poster" : "Admin"),
      displayNameOf(db, uid, "User"),
    ]);
    const ref = db.collection("job_reports").doc();
    await ref.set({
      taskId,
      taskTitle: String(task.title || "Task").slice(0, 200),
      posterUid: identity,
      posterName,
      reporterUid: uid,
      reporterName,
      reason,
      status: "open",
      createdAt: serverTimestamp(admin),
    });
    return res.json({ ok: true, reportId: ref.id, alreadyReported: false });
  } catch (err) {
    return sendApiError(res, err, "job report");
  }
});

async function requireAdminOnly(db, uid) {
  const snap = await db.collection("users").doc(uid).get();
  const user = snap.exists ? snap.data() : null;
  if (!user || user.isAdmin !== true) {
    throw new ApiError(403, "Ye section sirf admin ke liye hai.", "admin-only");
  }
  return user;
}

// GET /api/admin/reports — job reports, admin only (employee: 403).
app.get("/api/admin/reports", async (req, res) => {
  const ctx = requireAdmin(res, "Reports");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    await requireAdminOnly(db, uid);
    const snap = await db.collection("job_reports").limit(500).get();
    const reports = snap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        taskId: d.taskId || "",
        taskTitle: d.taskTitle || "Task",
        posterName: d.posterName || "",
        reporterName: d.reporterName || "",
        reason: d.reason || "",
        status: d.status === "resolved" ? "resolved" : "open",
        createdAt: tsMillis(d.createdAt) || null,
      };
    }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ ok: true, reports });
  } catch (err) {
    return sendApiError(res, err, "admin reports");
  }
});

// POST /api/admin/reports/resolve  Body: { id, action: "resolve"|"delete" }
app.post("/api/admin/reports/resolve", async (req, res) => {
  const ctx = requireAdmin(res, "Reports");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const id = cleanText((req.body || {}).id, 200);
  const action = String((req.body || {}).action || "");
  if (!id || !["resolve", "delete"].includes(action)) {
    return res.status(400).json({ ok: false, error: "Expected { id, action }." });
  }
  try {
    await requireAdminOnly(db, uid);
    const ref = db.collection("job_reports").doc(id);
    const snap = await ref.get();
    if (!snap.exists) throw new ApiError(404, "Report nahi mili.");
    if (action === "delete") await ref.delete();
    else await ref.update({ status: "resolved", resolvedAt: serverTimestamp(admin) });
    return res.json({ ok: true });
  } catch (err) {
    return sendApiError(res, err, "admin report resolve");
  }
});

// ---------------------------------------------------------------------------
// Internet Reward (Zong 50 GB for 100 Admin tasks in a month)
//
// Progress counts only the caller's approved (Satisfied) submissions on
// tasks titled "Task N/100 ..." (N = 1..100), approved in the current
// calendar month (Pakistan time, UTC+5, no DST). Each task number counts
// once. At 100/100 the member can claim once per month with their Zong
// number; claims live in the server-only internet_reward_claims
// collection (one doc per uid+month, create-only in a transaction, so a
// duplicate claim is refused). No balance moves here — the package is
// sent by the admin outside the app; admin marks the claim Done.
// ---------------------------------------------------------------------------

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
function internetRewardMonth(nowMs) {
  const pkt = new Date((nowMs || Date.now()) + PKT_OFFSET_MS);
  const year = pkt.getUTCFullYear();
  const month = pkt.getUTCMonth();
  return {
    monthKey: year + "-" + String(month + 1).padStart(2, "0"),
    startMs: Date.UTC(year, month, 1) - PKT_OFFSET_MS,
    endMs: Date.UTC(year, month + 1, 1) - PKT_OFFSET_MS,
  };
}
function internetRewardTaskNumber(title) {
  const m = /^Task (\d{1,3})\/100(?![0-9])/.exec(String(title || "").trim());
  if (!m) return 0;
  const n = Number(m[1]);
  return n >= 1 && n <= 100 ? n : 0;
}
async function internetRewardProgress(db, uid, month) {
  const subsSnap = await db.collection("task_submissions")
    .where("uid", "==", uid).limit(5000).get();
  const approved = [];
  subsSnap.docs.forEach((d) => {
    const s = d.data() || {};
    if (String(s.status || "").toLowerCase() !== "approved") return;
    const at = tsMillis(s.reviewedAt) || tsMillis(s.createdAt);
    if (!at || at < month.startMs || at >= month.endMs) return;
    approved.push(s);
  });
  // Titles: submission.taskTitle when present, else look the task up.
  const needTitle = approved.filter((s) => !isNonEmptyString(s.taskTitle) && s.taskId);
  const titleByTaskId = new Map();
  for (let i = 0; i < needTitle.length; i += 30) {
    const ids = Array.from(new Set(needTitle.slice(i, i + 30).map((s) => s.taskId)));
    const snaps = await Promise.all(ids.map((id) => db.collection("tasks").doc(id).get()));
    snaps.forEach((snap, j) => {
      if (snap.exists) titleByTaskId.set(ids[j], String((snap.data() || {}).title || ""));
    });
  }
  const done = new Set();
  approved.forEach((s) => {
    const title = isNonEmptyString(s.taskTitle) ? s.taskTitle : titleByTaskId.get(s.taskId);
    const n = internetRewardTaskNumber(title);
    if (n) done.add(n);
  });
  return Math.min(done.size, 100);
}
function internetRewardClaimOut(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    uid: d.uid || "",
    name: d.name || "",
    email: d.email || "",
    zongNumber: d.zongNumber || "",
    monthKey: d.monthKey || "",
    progress: num(d.progress, 0),
    status: d.status === "done" ? "done" : "pending",
    createdAt: tsMillis(d.createdAt) || null,
    doneAt: tsMillis(d.doneAt) || null,
  };
}
function normalizeZongNumber(value) {
  let digits = String(value || "").replace(/[^0-9]/g, "");
  if (digits.startsWith("92") && digits.length === 12) digits = "0" + digits.slice(2);
  return /^03\d{9}$/.test(digits) ? digits : "";
}

// GET /api/internet-reward — own progress this month + own claim, if any.
app.get("/api/internet-reward", async (req, res) => {
  const ctx = requireAdmin(res, "Internet Reward");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    const month = internetRewardMonth();
    const progress = await internetRewardProgress(db, uid, month);
    const claimSnap = await db.collection("internet_reward_claims")
      .doc(uid + "_" + month.monthKey).get();
    return res.json({
      ok: true,
      monthKey: month.monthKey,
      monthStart: month.startMs,
      monthEnd: month.endMs,
      progress,
      target: 100,
      remaining: Math.max(0, 100 - progress),
      claim: claimSnap.exists ? internetRewardClaimOut(claimSnap) : null,
    });
  } catch (err) {
    return sendApiError(res, err, "internet reward");
  }
});

// POST /api/internet-reward/claim  Body: { zongNumber }
// Only at 100/100 this month; one claim per member per month.
app.post("/api/internet-reward/claim", async (req, res) => {
  const ctx = requireAdmin(res, "Internet Reward");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const zongNumber = normalizeZongNumber((req.body || {}).zongNumber);
  if (!zongNumber) {
    return res.status(400).json({
      ok: false,
      error: "Please write a valid mobile number, for example 03XX-XXXXXXX.",
    });
  }
  try {
    const month = internetRewardMonth();
    const progress = await internetRewardProgress(db, uid, month);
    if (progress < 100) {
      throw new ApiError(403,
        "Complete 100 tasks this month first — your progress is " + progress + "/100.",
        "progress-incomplete");
    }
    const userSnap = await db.collection("users").doc(uid).get();
    const user = userSnap.exists ? (userSnap.data() || {}) : {};
    const ref = db.collection("internet_reward_claims").doc(uid + "_" + month.monthKey);
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      if (existing.exists) {
        throw new ApiError(409,
          "You have already claimed this month's Internet Reward.",
          "already-claimed");
      }
      tx.create(ref, {
        uid,
        name: cleanText(user.name, 80),
        email: cleanText(user.email, 120),
        zongNumber,
        monthKey: month.monthKey,
        progress,
        status: "pending",
        createdAt: serverTimestamp(admin),
      });
    });
    const claimSnap = await ref.get();
    return res.json({ ok: true, claim: internetRewardClaimOut(claimSnap) });
  } catch (err) {
    return sendApiError(res, err, "internet reward claim");
  }
});

// GET /api/admin/internet-reward-claims — admin only (employee: 403).
app.get("/api/admin/internet-reward-claims", async (req, res) => {
  const ctx = requireAdmin(res, "Internet Reward claims");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    await requireAdminOnly(db, uid);
    const snap = await db.collection("internet_reward_claims").limit(500).get();
    const claims = snap.docs.map(internetRewardClaimOut)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ ok: true, claims });
  } catch (err) {
    return sendApiError(res, err, "admin internet reward claims");
  }
});

// POST /api/admin/internet-reward-claims/done  Body: { id } — admin only.
app.post("/api/admin/internet-reward-claims/done", async (req, res) => {
  const ctx = requireAdmin(res, "Internet Reward claims");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const id = cleanText((req.body || {}).id, 200);
  if (!id) return res.status(400).json({ ok: false, error: "Expected { id }." });
  try {
    await requireAdminOnly(db, uid);
    const ref = db.collection("internet_reward_claims").doc(id);
    const snap = await ref.get();
    if (!snap.exists) throw new ApiError(404, "Claim nahi mila.");
    if ((snap.data() || {}).status !== "done") {
      await ref.update({
        status: "done",
        doneAt: serverTimestamp(admin),
        doneBy: uid,
      });
    }
    const updated = await ref.get();
    return res.json({ ok: true, claim: internetRewardClaimOut(updated) });
  } catch (err) {
    return sendApiError(res, err, "admin internet reward claim done");
  }
});

// POST /api/task-posted  Body: { taskId } — poster/admin just posted a
// task from the browser; notify the poster's followers (once-only).
// Caller must be the task's poster identity; old tasks are ignored.
app.post("/api/task-posted", async (req, res) => {
  const ctx = requireAdmin(res, "Task posted");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const taskId = cleanText((req.body || {}).taskId, 200);
  if (!taskId) return res.status(400).json({ ok: false, error: "Missing taskId." });
  try {
    const snap = await db.collection("tasks").doc(taskId).get();
    if (!snap.exists) throw new ApiError(404, "Task not found.");
    const task = snap.data() || {};
    const mine = [task.postedBy, task.postedByEmployeeUid, task.createdByAdmin]
      .some((v) => isNonEmptyString(v) && v.trim() === uid);
    if (!mine) throw new ApiError(403, "This task is not yours.");
    const createdMs = tsMillis(task.createdAt);
    if (createdMs && Date.now() - createdMs > 7 * 86400000) {
      return res.json({ ok: true, notified: 0, skipped: "old-task" });
    }
    const result = await notifyFollowersOfTask(admin, db, taskId);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return sendApiError(res, err, "task posted");
  }
});

// GET /api/store/catalog — active products + shops for signed-in users.
app.get("/api/store/catalog", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    const [products, shops] = await Promise.all([
      db.collection("store_products").limit(500).get(),
      db.collection("store_shops").limit(500).get(),
    ]);
    const activeOnly = (snap) =>
      snap.docs.map(storeDocOut).filter((d) => d.active !== false)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ ok: true, products: activeOnly(products), shops: activeOnly(shops) });
  } catch (err) {
    return sendApiError(res, err, "store catalog");
  }
});

// GET /api/store/me — own orders + claims (cashback summary client-side).
app.get("/api/store/me", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    const [orders, claims] = await Promise.all([
      db.collection("store_orders").where("uid", "==", uid).limit(200).get(),
      db.collection("cashback_claims").where("uid", "==", uid).limit(200).get(),
    ]);
    const newest = (snap) => snap.docs.map(storeDocOut)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ ok: true, orders: newest(orders), claims: newest(claims) });
  } catch (err) {
    return sendApiError(res, err, "store me");
  }
});

// POST /api/store/buy { productId, clientRequestId? }
app.post("/api/store/buy", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const productId = cleanText(req.body && req.body.productId, 200);
  const clientRequestId = cleanText(req.body && req.body.clientRequestId, 80)
    .replace(/[^A-Za-z0-9_-]/g, "");
  if (!productId) return res.status(400).json({ ok: false, error: "Please choose a product." });
  const pushQueue = [];
  try {
    const result = await db.runTransaction(async (tx) => {
      const orderRef = clientRequestId
        ? db.collection("store_orders").doc(uid + "_" + clientRequestId)
        : db.collection("store_orders").doc();
      const productRef = db.collection("store_products").doc(productId);
      const userRef = db.collection("users").doc(uid);
      const [orderSnap, productSnap, userSnap] = await Promise.all([
        tx.get(orderRef), tx.get(productRef), tx.get(userRef),
      ]);
      if (orderSnap.exists) {
        return { order: storeDocOut(orderSnap), duplicate: true };
      }
      if (!productSnap.exists) throw new ApiError(404, "Product not found.");
      const product = productSnap.data();
      if (product.active === false) throw new ApiError(409, "This product is no longer available.", "inactive");
      const price = round2(num(product.price, 0));
      if (!(price > 0)) throw new ApiError(409, "The product price is not valid.");
      const stock = product.stock === null || product.stock === undefined ? null : Number(product.stock);
      if (stock !== null && !(stock > 0)) throw new ApiError(409, "This product is out of stock.", "out-of-stock");
      if (!userSnap.exists) throw new ApiError(404, "Profile not found.");
      const user = userSnap.data();
      const balance = round2(num(user.mainBalance, 0));
      if (balance < price) {
        throw new ApiError(400,
          "Your balance is too low — the price is " + money(price) + " and your balance is " + money(balance) + ".",
          "insufficient-balance");
      }
      const cashback = cashbackFor(price, product.cashbackPct);
      const order = {
        uid,
        userName: user.name || "",
        userEmail: user.email || "",
        productId,
        productName: product.name || "",
        category: product.category || "other",
        price,
        cashbackPct: round2(num(product.cashbackPct, 0)),
        cashback,
        stockTracked: stock !== null,
        status: "pending",
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      };
      tx.update(userRef, {
        mainBalance: round2(balance - price),
        updatedAt: serverTimestamp(admin),
      });
      if (stock !== null) {
        tx.update(productRef, { stock: stock - 1, updatedAt: serverTimestamp(admin) });
      }
      tx.set(orderRef, order);
      txNotify(tx, db, admin, uid, "Order placed",
        '"' + order.productName + '" order has been received. Cashback of ' + money(cashback) +
        " will be added to your balance after admin approval.", pushQueue);
      return { order: { id: orderRef.id, ...order, createdAt: Date.now(), updatedAt: Date.now() } };
    });
    await flushPushQueue(admin, db, pushQueue);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return sendApiError(res, err, "store buy");
  }
});

// POST /api/store/claim { shopId, amount, orderRef?, screenshotUrl? }
app.post("/api/store/claim", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const shopId = cleanText(req.body && req.body.shopId, 200);
  const amount = round2(Number(req.body && req.body.amount));
  const orderRefText = cleanText(req.body && req.body.orderRef, 500);
  const screenshotUrl = typeof (req.body && req.body.screenshotUrl) === "string"
    ? req.body.screenshotUrl : "";
  if (!shopId) return res.status(400).json({ ok: false, error: "Please choose a shop." });
  if (!(amount > 0) || amount > STORE_MAX_CLAIM_AMOUNT) {
    return res.status(400).json({
      ok: false,
      error: "Please enter an order amount above $0 and up to " + money(STORE_MAX_CLAIM_AMOUNT) + ".",
    });
  }
  if (!orderRefText && !screenshotUrl) {
    return res.status(400).json({ ok: false, error: "Please provide an order ID/text proof or a screenshot." });
  }
  if (screenshotUrl &&
      (!screenshotUrl.startsWith("data:image/") || screenshotUrl.length > 980000)) {
    return res.status(400).json({ ok: false, error: "The screenshot is not valid — please try a smaller image." });
  }
  const pushQueue = [];
  try {
    const result = await db.runTransaction(async (tx) => {
      const shopRef = db.collection("store_shops").doc(shopId);
      const userRef = db.collection("users").doc(uid);
      const [shopSnap, userSnap] = await Promise.all([tx.get(shopRef), tx.get(userRef)]);
      if (!shopSnap.exists) throw new ApiError(404, "Shop not found.");
      const shop = shopSnap.data();
      if (shop.active === false) throw new ApiError(409, "This shop is no longer available.", "inactive");
      const user = userSnap.exists ? userSnap.data() : {};
      const cashback = cashbackFor(amount, shop.cashbackPct);
      const claimRef = db.collection("cashback_claims").doc();
      const claim = {
        uid,
        userName: user.name || "",
        userEmail: user.email || "",
        shopId,
        shopName: shop.name || "",
        category: shop.category || "other",
        amount,
        cashbackPct: round2(num(shop.cashbackPct, 0)),
        cashback,
        orderRef: orderRefText,
        screenshotUrl,
        status: "pending",
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      };
      tx.set(claimRef, claim);
      txNotify(tx, db, admin, uid, "Cashback claim submitted",
        '"' + claim.shopName + '" cashback claim has been received (' + money(cashback) +
        "). It will be added to your balance after admin approval.", pushQueue);
      return { claim: { id: claimRef.id, ...claim, createdAt: Date.now(), updatedAt: Date.now() } };
    });
    await flushPushQueue(admin, db, pushQueue);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return sendApiError(res, err, "store claim");
  }
});

// GET /api/store/admin — all products/shops + review queues (admin only).
app.get("/api/store/admin", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    await requireStoreAdmin(db, uid);
    const [products, shops, orders, claims] = await Promise.all([
      db.collection("store_products").limit(500).get(),
      db.collection("store_shops").limit(500).get(),
      db.collection("store_orders").limit(300).get(),
      db.collection("cashback_claims").limit(300).get(),
    ]);
    const newest = (snap) => snap.docs.map(storeDocOut)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({
      ok: true,
      products: newest(products), shops: newest(shops),
      orders: newest(orders), claims: newest(claims),
    });
  } catch (err) {
    return sendApiError(res, err, "store admin");
  }
});

// POST /api/store/admin/product { id?, name, price, cashbackPct, category,
//   imageUrl?, description?, stock?, active? } — create or update.
app.post("/api/store/admin/product", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    await requireStoreAdmin(db, uid);
    const data = validateProductBody(req.body || {});
    const id = cleanText(req.body && req.body.id, 200);
    const ref = id ? db.collection("store_products").doc(id) : db.collection("store_products").doc();
    if (id) {
      const snap = await ref.get();
      if (!snap.exists) throw new ApiError(404, "Product nahi mila.");
      await ref.update({ ...data, updatedAt: serverTimestamp(admin) });
    } else {
      await ref.set({
        ...data,
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      });
    }
    const saved = await ref.get();
    return res.json({ ok: true, product: storeDocOut(saved) });
  } catch (err) {
    return sendApiError(res, err, "store admin product");
  }
});

// POST /api/store/admin/shop — create or update (same shape as product).
app.post("/api/store/admin/shop", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    await requireStoreAdmin(db, uid);
    const data = validateShopBody(req.body || {});
    const id = cleanText(req.body && req.body.id, 200);
    const ref = id ? db.collection("store_shops").doc(id) : db.collection("store_shops").doc();
    if (id) {
      const snap = await ref.get();
      if (!snap.exists) throw new ApiError(404, "Shop nahi mili.");
      await ref.update({ ...data, updatedAt: serverTimestamp(admin) });
    } else {
      await ref.set({
        ...data,
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      });
    }
    const saved = await ref.get();
    return res.json({ ok: true, shop: storeDocOut(saved) });
  } catch (err) {
    return sendApiError(res, err, "store admin shop");
  }
});

// POST /api/store/admin/delete { kind: "product"|"shop", id }
app.post("/api/store/admin/delete", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  try {
    await requireStoreAdmin(db, uid);
    const kind = String((req.body && req.body.kind) || "");
    const id = cleanText(req.body && req.body.id, 200);
    if (!["product", "shop"].includes(kind) || !id) {
      throw new ApiError(400, "Delete ke liye sahi item choose karo.");
    }
    const ref = db.collection(kind === "product" ? "store_products" : "store_shops").doc(id);
    const snap = await ref.get();
    if (!snap.exists) throw new ApiError(404, "Item nahi mila.");
    await ref.delete();
    return res.json({ ok: true, deleted: true });
  } catch (err) {
    return sendApiError(res, err, "store admin delete");
  }
});

// POST /api/store/admin/review { kind: "order"|"claim", id, decision }
// Order approve: credit cashback. Order reject: refund price + restore
// stock. Claim approve: credit cashback. Claim reject: no credit.
// Idempotent: already-reviewed -> 409, never double credit/refund.
app.post("/api/store/admin/review", async (req, res) => {
  const ctx = requireAdmin(res, "Store");
  if (!ctx) return;
  const { admin, db } = ctx;
  const uid = await authenticate(req, res, admin);
  if (!uid) return;
  const kind = String((req.body && req.body.kind) || "");
  const id = cleanText(req.body && req.body.id, 300);
  const decision = String((req.body && req.body.decision) || "");
  if (!["order", "claim"].includes(kind) || !id || !["approve", "reject"].includes(decision)) {
    return res.status(400).json({ ok: false, error: "Review ki details theek nahi hain." });
  }
  const pushQueue = [];
  try {
    await requireStoreAdmin(db, uid);
    const result = await db.runTransaction(async (tx) => {
      const ref = db.collection(kind === "order" ? "store_orders" : "cashback_claims").doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) throw new ApiError(404, kind === "order" ? "Order nahi mila." : "Claim nahi mila.");
      const item = snap.data();
      if (String(item.status || "").toLowerCase() !== "pending") {
        throw new ApiError(409, "Ye pehle hi review ho chuka hai.", "already-reviewed");
      }
      const ownerUid = item.uid;
      const userRef = db.collection("users").doc(ownerUid);
      const userSnap = await tx.get(userRef);
      const user = userSnap.exists ? userSnap.data() : {};
      const balance = round2(num(user.mainBalance, 0));
      const cashback = round2(num(item.cashback, 0));
      let productRef = null;
      let productSnap = null;
      if (kind === "order" && decision === "reject" && item.stockTracked && item.productId) {
        productRef = db.collection("store_products").doc(item.productId);
        productSnap = await tx.get(productRef);
      }
      const approved = decision === "approve";
      let delta = 0;
      if (approved) delta = cashback;
      else if (kind === "order") delta = round2(num(item.price, 0));
      if (delta && userSnap.exists) {
        tx.update(userRef, {
          mainBalance: round2(balance + delta),
          updatedAt: serverTimestamp(admin),
        });
      }
      if (productRef && productSnap && productSnap.exists) {
        const p = productSnap.data();
        if (p.stock !== null && p.stock !== undefined) {
          tx.update(productRef, {
            stock: Number(p.stock || 0) + 1,
            updatedAt: serverTimestamp(admin),
          });
        }
      }
      tx.update(ref, {
        status: approved ? "approved" : "rejected",
        reviewedBy: uid,
        reviewedAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      });
      const label = kind === "order" ? (item.productName || "Order") : (item.shopName || "Shop");
      if (approved) {
        txNotify(tx, db, admin, ownerUid, "Cashback approved",
          '"' + label + '" cashback of ' + money(cashback) + " has been added to your balance.", pushQueue);
      } else if (kind === "order") {
        txNotify(tx, db, admin, ownerUid, "Order rejected — refund",
          '"' + label + '" order has been rejected, and ' + money(delta) +
          " has been returned to your balance.", pushQueue);
      } else {
        txNotify(tx, db, admin, ownerUid, "Cashback claim rejected",
          '"' + label + '" cashback claim has been rejected.', pushQueue);
      }
      return { status: approved ? "approved" : "rejected", cashback, refunded: !approved && kind === "order" ? delta : 0 };
    });
    await flushPushQueue(admin, db, pushQueue);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return sendApiError(res, err, "store admin review");
  }
});

// ---------------------------------------------------------------------------
// Binance Pay merchant API
// Docs: POST https://bpay.binanceapi.com/binancepay/openapi/v2/order and
// /binancepay/openapi/v2/order/query. Signature = upper-case hex
// HMAC-SHA512(secret, timestamp + "\n" + nonce + "\n" + body + "\n") with
// headers BinancePay-Timestamp / -Nonce (32 chars) / -Certificate-SN
// (API key) / -Signature. Query data.status PAID = paid, data.totalFee
// (newer: data.orderAmount) = order amount, currency USDT 1:1 with USD.
// No documented sandbox host: BINANCE_PAY_TEST_MODE only prefixes the
// merchantTradeNo with TEST and is reported in /api/config — it still
// needs real merchant keys and never fakes success.
// ---------------------------------------------------------------------------

async function binancePayRequest(pathname, bodyObject) {
  const body = JSON.stringify(bodyObject);
  const timestamp = String(Date.now());
  const nonce = crypto.randomBytes(16).toString("hex"); // 32 chars
  const payload = timestamp + "\n" + nonce + "\n" + body + "\n";
  const signature = crypto
    .createHmac("sha512", process.env.BINANCE_PAY_API_SECRET)
    .update(payload)
    .digest("hex")
    .toUpperCase();
  let result;
  try {
    result = await fetchJson("https://bpay.binanceapi.com" + pathname, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "BinancePay-Timestamp": timestamp,
        "BinancePay-Nonce": nonce,
        "BinancePay-Certificate-SN": process.env.BINANCE_PAY_API_KEY,
        "BinancePay-Signature": signature,
      },
      body,
    });
  } catch (err) {
    throw new ApiError(502, "Could not reach Binance Pay. Please try again.", "gateway-unreachable");
  }
  const json = result.json || {};
  if (result.status !== 200 || json.status !== "SUCCESS" || String(json.code) !== "000000") {
    console.error(
      "Binance Pay error:",
      "http", result.status,
      "code", json.code || "-",
      "message", json.errorMessage || "-"
    );
    throw new ApiError(
      502,
      "Binance Pay refused the request" +
        (json.errorMessage ? ": " + json.errorMessage : "") +
        " (code " + (json.code || result.status) + ").",
      "gateway-error"
    );
  }
  return json.data || {};
}

async function binancePayCreateOrder(merchantTradeNo, amountUsd) {
  const data = await binancePayRequest("/binancepay/openapi/v2/order", {
    env: { terminalType: "WEB" },
    merchantTradeNo,
    orderAmount: amountUsd,
    currency: "USDT",
    description: "Go Earn Vehari deposit",
    goods: {
      goodsType: "02", // virtual goods
      goodsCategory: "Z000", // others
      referenceGoodsId: "go-earn-deposit",
      goodsName: "Go Earn Vehari deposit",
      goodsDetail: "Balance deposit " + money(amountUsd),
    },
  });
  return {
    gatewayOrderId: data.prepayId || "",
    checkoutUrl: data.checkoutUrl || data.universalUrl || "",
    qrContent: data.qrContent || "",
  };
}

async function binancePayQueryOrder(deposit) {
  const query = { merchantTradeNo: deposit.merchantTradeNo };
  if (deposit.gatewayOrderId) query.prepayId = deposit.gatewayOrderId;
  const data = await binancePayRequest("/binancepay/openapi/v2/order/query", query);
  const paidAmount = num(Number(data.totalFee), NaN);
  const orderAmount = num(Number(data.orderAmount), NaN);
  return {
    paid: data.status === "PAID",
    gatewayStatus: data.status || "",
    amount: Number.isFinite(paidAmount) ? paidAmount : orderAmount,
    currency: data.currency || "",
    gatewayTxnId: data.transactionId || "",
  };
}

// ---------------------------------------------------------------------------
// Easypaisa (Easypay) REST API — Mobile Account initiate + inquiry.
// Staging: https://easypaystg.easypaisa.com.pk/easypay-service/rest/v4/
// Live:    https://easypay.easypaisa.com.pk/easypay-service/rest/v4/
// POST initiate-ma-transaction { orderId, storeId, transactionAmount,
// transactionType:"MA", mobileAccountNo, emailAddress, tokenExpiry } and
// POST inquire-transaction { orderId, storeId, accountNum? }, header
// Credentials: Base64(username:password). responseCode "0000" = accepted;
// inquiry transactionStatus "PAID" = paid, transactionAmount in PKR.
// The hash key belongs to the hosted-checkout (merchantHashedReq) variant
// and is not sent on this REST flow; it is still required in env so a
// half-configured merchant account reports as not configured. Some
// merchant accounts also need EASYPAISA_ACCOUNT_NUM (merchant account
// number) on inquiry — set it if Easypaisa issued one. Ambiguities here
// need one live/sandbox merchant test to confirm (see README).
// ---------------------------------------------------------------------------

function easypaisaBaseUrl() {
  return envBool("EASYPAISA_TEST_MODE")
    ? "https://easypaystg.easypaisa.com.pk/easypay-service/rest/v4"
    : "https://easypay.easypaisa.com.pk/easypay-service/rest/v4";
}

async function easypaisaRequest(pathname, bodyObject) {
  const credentials = Buffer.from(
    process.env.EASYPAISA_USERNAME + ":" + process.env.EASYPAISA_PASSWORD
  ).toString("base64");
  let result;
  try {
    result = await fetchJson(easypaisaBaseUrl() + pathname, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Credentials: credentials,
      },
      body: JSON.stringify(bodyObject),
    });
  } catch (err) {
    throw new ApiError(502, "Could not reach Easypaisa. Please try again.", "gateway-unreachable");
  }
  const json = result.json || {};
  const code = String(json.responseCode == null ? "" : json.responseCode);
  if (result.status !== 200 || (code && code !== "0000")) {
    console.error(
      "Easypaisa error:",
      "http", result.status,
      "responseCode", code || "-",
      "responseDesc", json.responseDesc || "-"
    );
    throw new ApiError(
      502,
      "Easypaisa refused the request" +
        (json.responseDesc ? ": " + json.responseDesc : "") +
        " (code " + (code || result.status) + ").",
      "gateway-error"
    );
  }
  return json;
}

// "20261209 173000" style token expiry, 1 hour ahead in PKT (UTC+5).
function easypaisaTokenExpiry() {
  const pkt = new Date(Date.now() + 60 * 60 * 1000 + 5 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    pkt.getUTCFullYear() +
    pad(pkt.getUTCMonth() + 1) +
    pad(pkt.getUTCDate()) +
    " " +
    pad(pkt.getUTCHours()) +
    pad(pkt.getUTCMinutes()) +
    pad(pkt.getUTCSeconds())
  );
}

// Normalize a Pakistani mobile number to 03xxxxxxxxx, or "" when invalid.
function normalizePkPhone(phone) {
  let digits = String(phone || "").replace(/[^\d]/g, "");
  if (digits.startsWith("92") && digits.length === 12) digits = "0" + digits.slice(2);
  return /^03\d{9}$/.test(digits) ? digits : "";
}

async function easypaisaInitiate(orderId, amountPkr, phone, email) {
  const data = await easypaisaRequest("/initiate-ma-transaction", {
    orderId,
    storeId: process.env.EASYPAISA_STORE_ID,
    transactionAmount: amountPkr.toFixed(2),
    transactionType: "MA",
    mobileAccountNo: phone,
    emailAddress: email || "",
    tokenExpiry: easypaisaTokenExpiry(),
  });
  return {
    gatewayOrderId: data.transactionId || "",
    paymentToken: data.paymentToken || "",
  };
}

async function easypaisaInquire(deposit) {
  const body = {
    orderId: deposit.merchantTradeNo,
    storeId: process.env.EASYPAISA_STORE_ID,
  };
  if (process.env.EASYPAISA_ACCOUNT_NUM) {
    body.accountNum = process.env.EASYPAISA_ACCOUNT_NUM;
  }
  const data = await easypaisaRequest("/inquire-transaction", body);
  return {
    paid: String(data.transactionStatus || "").toUpperCase() === "PAID",
    gatewayStatus: data.transactionStatus || "",
    amount: num(Number(data.transactionAmount), NaN),
    gatewayTxnId: data.transactionId || "",
  };
}

// ---------------------------------------------------------------------------
// Gateway auto deposit endpoints
// ---------------------------------------------------------------------------

// POST /api/gateway/create-payment
// Body: { gateway: "binance-pay" | "easypaisa", amount, phone? }
// Binance Pay amount is USD (USDT 1:1). Easypaisa amount is PKR and the
// USD credit is amount / settings.pkrRate. A pending deposits document is
// created only when the gateway is configured; the gateway order is then
// created server-side. Nothing is credited here — verify-payment does
// that after querying the gateway.
app.post("/api/gateway/create-payment", async (req, res) => {
  const ctx = requireAdmin(res, "Gateway deposit");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  // Deposit sirf USDT (BEP20) aur Easypaisa manual hai (2026-12-17):
  // nayi gateway (Binance Pay / Easypaisa auto) payment band hai. Gateway
  // code dormant hai; purani pending gateway payment verify-payment se
  // ab bhi check/credit ho sakti hai taake paid paisa phanse na.
  return res.status(400).json({
    ok: false,
    error: "Auto deposit is not available. Please deposit with USDT (BEP20) or Easypaisa.",
    reason: "method-not-available",
  });

  const body = req.body || {};
  const gateway = body.gateway;
  const amount = Number(body.amount);
  if (
    (gateway !== "binance-pay" && gateway !== "easypaisa") ||
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    return res.status(400).json({
      ok: false,
      error: 'Expected { gateway: "binance-pay" | "easypaisa", amount: number > 0 }.',
    });
  }

  const configured =
    gateway === "binance-pay" ? binancePayConfigured() : easypaisaConfigured();
  if (!configured) {
    return res.status(503).json({
      ok: false,
      error:
        (gateway === "binance-pay" ? "Binance Pay" : "Easypaisa") +
        " is not configured on the server yet. Manual deposit is still available.",
      reason: "gateway-not-configured",
    });
  }

  try {
    let amountUsd;
    let amountPkr = null;
    let phone = "";
    if (gateway === "binance-pay") {
      amountUsd = round2(amount);
      if (amountUsd < 0.01) {
        return res.status(400).json({ ok: false, error: "Amount is too small (minimum $0.01)." });
      }
    } else {
      amountPkr = round2(amount);
      phone = normalizePkPhone(body.phone);
      if (!phone) {
        return res.status(400).json({
          ok: false,
          error: "A valid Easypaisa mobile number (03xxxxxxxxx) is required.",
        });
      }
      const settings = await readSettings(db);
      const pkrRate = num(settings.pkrRate, NaN);
      if (!Number.isFinite(pkrRate) || pkrRate <= 0) {
        return res.status(400).json({
          ok: false,
          error:
            "PKR rate is not set. Admin must set settings pkrRate (PKR per $1) before Easypaisa deposits.",
          reason: "pkr-rate-missing",
        });
      }
      amountUsd = round2(amountPkr / pkrRate);
      if (amountUsd < 0.01) {
        return res.status(400).json({
          ok: false,
          error: "Amount is too small at the current PKR rate (minimum $0.01 credit).",
        });
      }
    }

    const testMode =
      gateway === "binance-pay"
        ? envBool("BINANCE_PAY_TEST_MODE")
        : envBool("EASYPAISA_TEST_MODE");
    const merchantTradeNo = newMerchantTradeNo(testMode);
    const depositRef = db.collection("deposits").doc();
    const depositDoc = {
      uid,
      amount: amountUsd,
      method: gateway === "binance-pay" ? "Binance Pay" : "Easypaisa",
      gateway,
      autoDeposit: true,
      source: "gateway",
      status: "pending",
      merchantTradeNo,
      gatewayOrderId: "",
      testMode,
      createdAt: serverTimestamp(admin),
      updatedAt: serverTimestamp(admin),
    };
    if (amountPkr != null) depositDoc.amountPkr = amountPkr;
    await depositRef.set(depositDoc);

    try {
      let created;
      let instructions;
      if (gateway === "binance-pay") {
        created = await binancePayCreateOrder(merchantTradeNo, amountUsd);
        instructions =
          "Open the Binance Pay checkout (or scan the QR) and pay " +
          money(amountUsd) +
          " USDT. Then come back and tap Check & credit.";
      } else {
        const userSnap = await db.collection("users").doc(uid).get();
        const email = userSnap.exists ? userSnap.data().email || "" : "";
        created = await easypaisaInitiate(merchantTradeNo, amountPkr, phone, email);
        instructions =
          "Easypaisa payment request sent to " +
          phone +
          " for PKR " +
          amountPkr.toFixed(2) +
          ". Approve it in the Easypaisa app (enter your PIN), then tap Check & credit.";
      }
      await depositRef.update({
        gatewayOrderId: created.gatewayOrderId || "",
        checkoutUrl: created.checkoutUrl || "",
        qrContent: created.qrContent || "",
        updatedAt: serverTimestamp(admin),
      });
      const response = {
        ok: true,
        paymentId: depositRef.id,
        gateway,
        amountUsd,
        instructions,
      };
      if (amountPkr != null) response.amountPkr = amountPkr;
      if (created.checkoutUrl) response.checkoutUrl = created.checkoutUrl;
      if (created.qrContent) response.qrContent = created.qrContent;
      response.gatewayOrderId = created.gatewayOrderId || "";
      response.merchantTradeNo = merchantTradeNo;
      return res.json(response);
    } catch (gatewayErr) {
      // Keep the record as failed (never pending, never credited).
      await depositRef
        .update({
          status: "failed",
          gatewayError: gatewayErr.message || "Gateway error",
          updatedAt: serverTimestamp(admin),
        })
        .catch(() => {});
      throw gatewayErr;
    }
  } catch (err) {
    return sendApiError(res, err, "gateway-create-payment");
  }
});

// POST /api/gateway/verify-payment
// Body: { paymentId } — owner only. Queries the gateway server-side and
// credits only when the gateway confirms PAID and the paid amount matches
// the recorded amount (within 1 cent USD / exact PKR). Idempotent: an
// already-approved deposit returns paid without crediting again.
app.post("/api/gateway/verify-payment", async (req, res) => {
  const ctx = requireAdmin(res, "Gateway deposit verification");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  const paymentId = isNonEmptyString(req.body && req.body.paymentId)
    ? req.body.paymentId.trim()
    : "";
  if (!paymentId) {
    return res.status(400).json({ ok: false, error: "Expected { paymentId }." });
  }

  try {
    const depositRef = db.collection("deposits").doc(paymentId);
    const snap = await depositRef.get();
    if (!snap.exists) throw new ApiError(404, "Payment not found.");
    const deposit = snap.data();
    if (deposit.uid !== uid) {
      throw new ApiError(403, "This payment belongs to another account.");
    }
    if (deposit.status === "approved") {
      return res.json({
        ok: true,
        paid: true,
        status: "approved",
        amount: round2(num(deposit.amount, 0)),
      });
    }
    if (deposit.gateway !== "binance-pay" && deposit.gateway !== "easypaisa") {
      throw new ApiError(400, "This is not a gateway payment.", "not-gateway");
    }
    if (deposit.status !== "pending") {
      return res.json({ ok: true, paid: false, status: deposit.status || "pending" });
    }
    const configured =
      deposit.gateway === "binance-pay" ? binancePayConfigured() : easypaisaConfigured();
    if (!configured) {
      return res.status(503).json({
        ok: false,
        error: "This gateway is not configured on the server yet.",
        reason: "gateway-not-configured",
      });
    }

    const result =
      deposit.gateway === "binance-pay"
        ? await binancePayQueryOrder(deposit)
        : await easypaisaInquire(deposit);

    if (!result.paid) {
      return res.json({
        ok: true,
        paid: false,
        status: "pending",
        gatewayStatus: result.gatewayStatus || "",
      });
    }

    // Amount must match what was recorded at creation.
    if (deposit.gateway === "binance-pay") {
      if (result.currency && result.currency !== "USDT") {
        throw new ApiError(
          409,
          "Paid currency " + result.currency + " does not match USDT. No amount credited.",
          "amount-mismatch"
        );
      }
      if (!Number.isFinite(result.amount) || Math.abs(round2(result.amount) - round2(deposit.amount)) > 0.01) {
        throw new ApiError(
          409,
          "Paid amount does not match the deposit amount. No amount credited — contact admin.",
          "amount-mismatch"
        );
      }
    } else {
      if (
        !Number.isFinite(result.amount) ||
        Math.abs(round2(result.amount) - round2(num(deposit.amountPkr, NaN))) > 0.005
      ) {
        throw new ApiError(
          409,
          "Paid PKR amount does not match the deposit amount. No amount credited — contact admin.",
          "amount-mismatch"
        );
      }
    }

    const amountUsd = round2(num(deposit.amount, 0));
    const pushQueue = [];
    const credited = await db.runTransaction(async (tx) => {
      const freshSnap = await tx.get(depositRef);
      if (!freshSnap.exists) throw new ApiError(404, "Payment not found.");
      const fresh = freshSnap.data();
      if (fresh.status === "approved") return false; // already credited
      if (fresh.status !== "pending") {
        throw new ApiError(409, "This payment is no longer pending.", "already-reviewed");
      }
      const userDataByUid = new Map();
      const memberData = await txReadUser(tx, db, userDataByUid, uid);
      if (!memberData) throw new ApiError(404, "Member account not found.");
      const deltas = new Map();
      addDelta(deltas, uid, amountUsd);
      txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);
      tx.update(depositRef, {
        status: "approved",
        gatewayTxnId: result.gatewayTxnId || "",
        reviewedAt: serverTimestamp(admin),
        reviewedBy: "gateway",
        updatedAt: serverTimestamp(admin),
      });
      txNotify(
        tx, db, admin, uid,
        "Deposit approved",
        money(amountUsd) + " deposit added to your balance.",
        pushQueue
      );
      return true;
    });
    await flushPushQueue(admin, db, pushQueue);
    return res.json({
      ok: true,
      paid: true,
      status: "approved",
      amount: amountUsd,
      alreadyCredited: !credited,
    });
  } catch (err) {
    return sendApiError(res, err, "gateway-verify-payment");
  }
});

// ---------------------------------------------------------------------------
// USDT on-chain (BEP20 default / TRC20)
// BEP20 USDT contract 0x55d398326f99059fF775485246999027B3197955 (18 dp),
// TRC20 USDT contract TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t (6 dp).
// Deposit verify reads the chain directly (BSC public RPC / TronGrid);
// auto withdraw signs with USDT_HOT_WALLET_PRIVATE_KEY (env only, never
// logged) via ethers v6 (BEP20) / tronweb (TRC20). The hot wallet address
// lives in settings.usdtHotWalletAddress and must match the key.
// ---------------------------------------------------------------------------

const USDT_BEP20_CONTRACT = "0x55d398326f99059fF775485246999027B3197955";
const USDT_TRC20_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ERC20_ABI = [
  "function balanceOf(address owner) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

function usdtNetwork(settings) {
  // Sirf BEP20 USDT (user faisla 2026-12-17): TRC20 band hai, settings mein
  // trc20 para ho tab bhi deposit/withdraw BEP20 par hi verify/send hoga.
  // TRC20 code dormant rehta hai.
  return "bep20";
}

function isValidUsdtAddress(network, address) {
  if (!isNonEmptyString(address)) return false;
  const value = address.trim();
  if (network === "bep20") return /^0x[0-9a-fA-F]{40}$/.test(value);
  try {
    return getTronWeb().isAddress(value);
  } catch (err) {
    return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(value);
  }
}

let tronWebInstance = null;
function getTronWeb() {
  if (tronWebInstance) return tronWebInstance;
  const { TronWeb } = require("tronweb");
  const headers = {};
  if (process.env.TRONGRID_API_KEY) {
    headers["TRON-PRO-API-KEY"] = process.env.TRONGRID_API_KEY;
  }
  tronWebInstance = new TronWeb({
    fullHost: process.env.TRONGRID_API_URL || "https://api.trongrid.io",
    headers,
  });
  return tronWebInstance;
}

function tronGridHeaders() {
  const headers = {};
  if (process.env.TRONGRID_API_KEY) {
    headers["TRON-PRO-API-KEY"] = process.env.TRONGRID_API_KEY;
  }
  return headers;
}

// Exact-cent comparison for a BigInt token value.
function tokenValueMatchesCents(value, decimals, amountUsd) {
  const cents = BigInt(Math.round(amountUsd * 100));
  const unitPerCent = 10n ** BigInt(decimals - 2);
  return value === cents * unitPerCent;
}

function tokenValueToUsd(value, decimals) {
  const unitPerCent = 10n ** BigInt(decimals - 2);
  return Number(value / unitPerCent) / 100;
}

async function bscRpc(method, params) {
  let result;
  try {
    result = await fetchJson(process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  } catch (err) {
    throw new ApiError(502, "Could not reach the BSC network. Please try again.", "chain-unreachable");
  }
  if (!result.json || result.json.error) {
    const message =
      result.json && result.json.error ? result.json.error.message : "RPC error";
    throw new ApiError(502, "BSC network error: " + message, "chain-error");
  }
  return result.json.result;
}

// Verify a BEP20 USDT transfer to the receiving address. Returns
// { value: BigInt } or throws ApiError with a clear refusal.
async function verifyBep20Deposit(txid, receivingAddress) {
  const receipt = await bscRpc("eth_getTransactionReceipt", [txid]);
  if (!receipt) {
    throw new ApiError(
      404,
      "Transaction not found or not confirmed yet. Wait for confirmation and try again.",
      "tx-not-found"
    );
  }
  if (receipt.status !== "0x1") {
    throw new ApiError(400, "This transaction failed on-chain. No amount credited.", "tx-failed");
  }
  const receivingTopic =
    "0x" + "0".repeat(24) + receivingAddress.trim().toLowerCase().replace(/^0x/, "");
  let total = 0n;
  let found = false;
  for (const log of receipt.logs || []) {
    if (
      String(log.address || "").toLowerCase() === USDT_BEP20_CONTRACT.toLowerCase() &&
      log.topics &&
      String(log.topics[0] || "").toLowerCase() === ERC20_TRANSFER_TOPIC &&
      String(log.topics[2] || "").toLowerCase() === receivingTopic
    ) {
      total += BigInt(log.data);
      found = true;
    }
  }
  if (!found) {
    throw new ApiError(
      400,
      "No USDT transfer to the deposit address was found in this transaction. No amount credited.",
      "wrong-address"
    );
  }
  return { value: total, decimals: 18 };
}

function tronAddressEquals(a, b) {
  if (!a || !b) return false;
  if (String(a).toLowerCase() === String(b).toLowerCase()) return true;
  try {
    const tronWeb = getTronWeb();
    const toBase58 = (value) =>
      String(value).startsWith("T") ? value : tronWeb.address.fromHex(value);
    return toBase58(a) === toBase58(b);
  } catch (err) {
    return false;
  }
}

async function verifyTrc20Deposit(txid, receivingAddress) {
  const base = (process.env.TRONGRID_API_URL || "https://api.trongrid.io").replace(/\/$/, "");
  let info;
  let events;
  try {
    info = await fetchJson(base + "/wallet/gettransactioninfobyid", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tronGridHeaders() },
      body: JSON.stringify({ value: txid }),
    });
    events = await fetchJson(base + "/v1/transactions/" + txid + "/events", {
      headers: tronGridHeaders(),
    });
  } catch (err) {
    throw new ApiError(502, "Could not reach the Tron network. Please try again.", "chain-unreachable");
  }
  const infoJson = info.json || {};
  if (!infoJson.id && !infoJson.blockNumber) {
    throw new ApiError(
      404,
      "Transaction not found or not confirmed yet. Wait for confirmation and try again.",
      "tx-not-found"
    );
  }
  const receiptResult = infoJson.receipt && infoJson.receipt.result;
  if (receiptResult && receiptResult !== "SUCCESS") {
    throw new ApiError(400, "This transaction failed on-chain. No amount credited.", "tx-failed");
  }
  let total = 0n;
  let found = false;
  for (const event of (events.json && events.json.data) || []) {
    if (
      event.event_name === "Transfer" &&
      tronAddressEquals(event.contract_address, USDT_TRC20_CONTRACT) &&
      event.result &&
      tronAddressEquals(event.result.to, receivingAddress.trim())
    ) {
      total += BigInt(event.result.value);
      found = true;
    }
  }
  if (!found) {
    throw new ApiError(
      400,
      "No USDT transfer to the deposit address was found in this transaction. No amount credited.",
      "wrong-address"
    );
  }
  return { value: total, decimals: 6 };
}


// ---------------------------------------------------------------------------
// USDT deposit WITHOUT txid: amount + sender address matching.
// The user sends USDT from their OWN wallet to the admin receiving address,
// then enters amount + their sender address. Server scans recent USDT
// Transfer logs (sender -> admin, exact amount) and credits the oldest
// matching UNUSED tx through the same create-only used-txid record as the
// txid flow, so one on-chain tx can never credit twice across both flows.
// Deposits sent from Binance/exchanges come from the exchange hot wallet,
// not the user's address, so those still need the txid flow.
// ---------------------------------------------------------------------------

const USDT_DEPOSIT_SCAN_DAYS = 7;
const USDT_DEPOSIT_MAX_AMOUNT = 10000;
const usdtSenderScanLastAt = new Map(); // uid -> ms, simple rate limit

function addressTopic(address) {
  return "0x" + "0".repeat(24) + address.trim().toLowerCase().replace(/^0x/, "");
}

// Group matched transfers by txid, keep exact-amount txs, oldest first.
// transfers: [{ txid, value: BigInt, order: number }]
function pickExactAmountTxids(transfers, decimals, amountUsd) {
  const byTxid = new Map();
  for (const t of transfers || []) {
    if (!t || !t.txid) continue;
    const entry = byTxid.get(t.txid) || { txid: t.txid, total: 0n, order: t.order || 0 };
    entry.total += BigInt(t.value);
    entry.order = Math.min(entry.order, t.order || 0);
    byTxid.set(t.txid, entry);
  }
  return [...byTxid.values()]
    .filter((e) => tokenValueMatchesCents(e.total, decimals, amountUsd))
    .sort((a, b) => a.order - b.order)
    .map((e) => e.txid);
}

// BEP20: eth_getLogs Transfer(sender -> admin) on the USDT contract over a
// bounded recent window. Chunked with limited concurrency; a chunk the RPC
// rejects for range size is split recursively. Overall deadline keeps the
// endpoint from hanging — on timeout the user can retry or use txid flow.
async function scanBep20SenderTransfers(senderAddress, receivingAddress, amount) {
  const deadline = Date.now() + 45000;
  const latestHex = await bscRpc("eth_blockNumber", []);
  const latest = parseInt(latestHex, 16);
  if (!Number.isFinite(latest) || latest <= 0) {
    throw new ApiError(502, "BSC network error. Please try again.", "chain-error");
  }
  // Estimate the block ~7 days ago from block timestamps (block time varies).
  let fromBlock = Math.max(0, latest - USDT_DEPOSIT_SCAN_DAYS * 86400);
  try {
    const latestBlock = await bscRpc("eth_getBlockByNumber", [latestHex, false]);
    const latestTs = latestBlock ? parseInt(latestBlock.timestamp, 16) : 0;
    if (latestTs > 0) {
      const targetTs = latestTs - USDT_DEPOSIT_SCAN_DAYS * 86400;
      let guess = fromBlock;
      for (let i = 0; i < 3; i++) {
        const block = await bscRpc("eth_getBlockByNumber", ["0x" + guess.toString(16), false]);
        const ts = block ? parseInt(block.timestamp, 16) : 0;
        if (!ts) break;
        const diffSec = ts - targetTs;
        if (Math.abs(diffSec) < 3600) break;
        // ~1 block/sec first guess; correction converges in 2-3 reads.
        guess = Math.max(0, Math.min(latest, guess - diffSec));
      }
      fromBlock = guess;
    }
  } catch (err) {
    if (err instanceof ApiError && err.reason === "chain-unreachable") throw err;
    // Timestamp estimation is best-effort; fall back to the block estimate.
  }

  const topics = [
    ERC20_TRANSFER_TOPIC,
    addressTopic(senderAddress),
    addressTopic(receivingAddress),
  ];
  const transfers = [];

  async function scanRange(start, end) {
    if (Date.now() > deadline) {
      throw new ApiError(
        502,
        "The payment search took too long. Please try again after a few minutes, or use the txid method.",
        "chain-timeout"
      );
    }
    let logs;
    try {
      logs = await bscRpc("eth_getLogs", [{
        address: USDT_BEP20_CONTRACT,
        topics,
        fromBlock: "0x" + start.toString(16),
        toBlock: "0x" + end.toString(16),
      }]);
    } catch (err) {
      // Range too large for this RPC: split and retry smaller chunks.
      if (end - start > 1000 && err instanceof ApiError && err.reason === "chain-error") {
        const mid = Math.floor((start + end) / 2);
        await scanRange(start, mid);
        await scanRange(mid + 1, end);
        return;
      }
      throw err;
    }
    for (const log of logs || []) {
      if (
        String(log.address || "").toLowerCase() !== USDT_BEP20_CONTRACT.toLowerCase() ||
        !log.topics ||
        String(log.topics[0] || "").toLowerCase() !== ERC20_TRANSFER_TOPIC ||
        String(log.topics[1] || "").toLowerCase() !== topics[1] ||
        String(log.topics[2] || "").toLowerCase() !== topics[2] ||
        log.removed
      ) continue;
      transfers.push({
        txid: String(log.transactionHash || "").toLowerCase(),
        value: BigInt(log.data),
        order: parseInt(log.blockNumber, 16) * 100000 + parseInt(log.logIndex || "0x0", 16),
      });
    }
  }

  const CHUNK = 20000;
  const ranges = [];
  for (let start = fromBlock; start <= latest; start += CHUNK) {
    ranges.push([start, Math.min(latest, start + CHUNK - 1)]);
  }
  let nextRange = 0;
  async function worker() {
    while (nextRange < ranges.length) {
      const [start, end] = ranges[nextRange++];
      await scanRange(start, end);
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, ranges.length) }, worker));
  return pickExactAmountTxids(transfers, 18, amount);
}

// TRC20: TronGrid TRC20 transfers TO the admin address in the window,
// filtered to the sender + exact amount. Paginated, bounded pages.
async function scanTrc20SenderTransfers(senderAddress, receivingAddress, amount) {
  const base = (process.env.TRONGRID_API_URL || "https://api.trongrid.io").replace(/\/$/, "");
  const minTimestamp = Date.now() - USDT_DEPOSIT_SCAN_DAYS * 86400 * 1000;
  const transfers = [];
  let fingerprint = "";
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({
      only_to: "true",
      limit: "200",
      contract_address: USDT_TRC20_CONTRACT,
      min_timestamp: String(minTimestamp),
      order_by: "block_timestamp,asc",
    });
    if (fingerprint) params.set("fingerprint", fingerprint);
    let result;
    try {
      result = await fetchJson(
        base + "/v1/accounts/" + encodeURIComponent(receivingAddress.trim()) +
          "/transactions/trc20?" + params.toString(),
        { headers: tronGridHeaders() },
        20000
      );
    } catch (err) {
      throw new ApiError(502, "Could not reach the Tron network. Please try again.", "chain-unreachable");
    }
    const rows = (result.json && result.json.data) || [];
    for (const row of rows) {
      if (
        row.type !== "Transfer" ||
        !tronAddressEquals(row.from, senderAddress.trim()) ||
        !tronAddressEquals(row.to, receivingAddress.trim()) ||
        !(row.token_info && tronAddressEquals(row.token_info.address, USDT_TRC20_CONTRACT))
      ) continue;
      transfers.push({
        txid: String(row.transaction_id || "").toLowerCase(),
        value: BigInt(row.value),
        order: Number(row.block_timestamp) || 0,
      });
    }
    fingerprint =
      result.json && result.json.meta && result.json.meta.fingerprint
        ? result.json.meta.fingerprint
        : "";
    if (!fingerprint || rows.length === 0) break;
  }
  return pickExactAmountTxids(transfers, 6, amount);
}

// Shared crediting path for BOTH USDT deposit flows (txid + sender match):
// ONE transaction records the txid create-only, creates the approved
// deposit, credits the balance and notifies. Throws ApiError 409
// txid-reused when the tx was already credited (either flow).
async function creditUsdtDeposit(admin, db, uid, network, txid, amount, extra) {
  const chainRef = db
    .collection("usdt_chain_txns")
    .doc(network + "_" + txid.replace(/^0x/, ""));
  const depositRef = db.collection("deposits").doc();
  const pushQueue = [];
  await db.runTransaction(async (tx) => {
    const chainSnap = await tx.get(chainRef);
    if (chainSnap.exists) {
      throw new ApiError(
        409,
        "This transaction has already been used for a deposit. No amount credited again.",
        "txid-reused"
      );
    }
    const userDataByUid = new Map();
    const memberData = await txReadUser(tx, db, userDataByUid, uid);
    if (!memberData) throw new ApiError(404, "Member account not found.");
    tx.create(chainRef, {
      uid,
      network,
      txid,
      amount,
      depositId: depositRef.id,
      createdAt: serverTimestamp(admin),
    });
    tx.set(depositRef, {
      uid,
      amount,
      method: "USDT",
      gateway: "usdt",
      autoDeposit: true,
      source: "gateway",
      status: "approved",
      txid,
      network,
      ...(extra || {}),
      reviewedAt: serverTimestamp(admin),
      reviewedBy: "usdt-verify",
      createdAt: serverTimestamp(admin),
      updatedAt: serverTimestamp(admin),
    });
    const deltas = new Map();
    addDelta(deltas, uid, amount);
    txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);
    txNotify(
      tx, db, admin, uid,
      "Deposit approved",
      money(amount) + " USDT deposit added to your balance.",
      pushQueue
    );
  });
  await flushPushQueue(admin, db, pushQueue);
  return depositRef;
}

function usdtReceivingAddressOr503(res, settings) {
  const network = usdtNetwork(settings);
  const receivingAddress = isNonEmptyString(settings.usdtReceivingAddress)
    ? settings.usdtReceivingAddress.trim()
    : "";
  if (!receivingAddress || !isValidUsdtAddress(network, receivingAddress)) {
    res.status(503).json({
      ok: false,
      error:
        "USDT deposit address is not configured. Admin must set it in Settings first.",
      reason: "usdt-not-configured",
    });
    return null;
  }
  return { network, receivingAddress };
}

// POST /api/usdt/verify-deposit
// Body: { txid, amount } — network + receiving address come from settings
// (server-side). On success, ONE transaction records the txid create-only
// (usdt_chain_txns/{network}_{txid}), creates an approved deposit, credits
// the balance and notifies. Refusals never record the txid.
app.post("/api/usdt/verify-deposit", async (req, res) => {
  const ctx = requireAdmin(res, "USDT deposit verification");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  const body = req.body || {};
  const amount = round2(Number(body.amount));
  const rawTxid = isNonEmptyString(body.txid) ? body.txid.trim() : "";
  if (!rawTxid || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({
      ok: false,
      error: "Expected { txid, amount: number > 0 }.",
    });
  }

  try {
    const settings = await readSettings(db);
    const configured = usdtReceivingAddressOr503(res, settings);
    if (!configured) return;
    const { network, receivingAddress } = configured;
    const txid =
      network === "bep20"
        ? rawTxid.toLowerCase()
        : rawTxid.replace(/^0x/i, "").toLowerCase();
    const txidValid =
      network === "bep20"
        ? /^0x[0-9a-f]{64}$/.test(txid)
        : /^[0-9a-f]{64}$/.test(txid);
    if (!txidValid) {
      return res.status(400).json({
        ok: false,
        error:
          network === "bep20"
            ? "Invalid transaction hash (expected 0x + 64 hex characters)."
            : "Invalid transaction ID (expected 64 hex characters).",
      });
    }

    const verified =
      network === "bep20"
        ? await verifyBep20Deposit(txid, receivingAddress)
        : await verifyTrc20Deposit(txid, receivingAddress);
    if (!tokenValueMatchesCents(verified.value, verified.decimals, amount)) {
      throw new ApiError(
        409,
        "On-chain amount (" +
          money(tokenValueToUsd(verified.value, verified.decimals)) +
          ") does not match the amount you entered (" +
          money(amount) +
          "). No amount credited — check the amount and try again.",
        "amount-mismatch"
      );
    }

    const depositRef = await creditUsdtDeposit(admin, db, uid, network, txid, amount, {
      verifyMethod: "txid",
    });
    return res.json({
      ok: true,
      paid: true,
      status: "approved",
      amount,
      paymentId: depositRef.id,
      txid,
      network,
    });
  } catch (err) {
    if (err && (err.code === 6 || /already exists/i.test(err.message || ""))) {
      return res.status(409).json({
        ok: false,
        error:
          "This transaction has already been used for a deposit. No amount credited again.",
        reason: "txid-reused",
      });
    }
    return sendApiError(res, err, "usdt-verify-deposit");
  }
});


// POST /api/usdt/verify-deposit-by-sender
// Body: { amount, senderAddress } — no txid. Server scans recent USDT
// transfers from senderAddress to the admin receiving address with the
// exact amount and credits the oldest UNUSED match (one per request).
// No match credits nothing and burns nothing.
app.post("/api/usdt/verify-deposit-by-sender", async (req, res) => {
  const ctx = requireAdmin(res, "USDT deposit verification");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  const body = req.body || {};
  const amount = round2(Number(body.amount));
  const senderAddress = isNonEmptyString(body.senderAddress)
    ? body.senderAddress.trim()
    : "";
  if (
    !senderAddress ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > USDT_DEPOSIT_MAX_AMOUNT ||
    Math.abs(Number(body.amount) - amount) > 0.000001
  ) {
    return res.status(400).json({
      ok: false,
      error:
        "Expected { amount: number > 0 (max " + USDT_DEPOSIT_MAX_AMOUNT +
        ", up to 2 decimals), senderAddress }.",
    });
  }

  const lastScanAt = usdtSenderScanLastAt.get(uid) || 0;
  if (Date.now() - lastScanAt < 8000) {
    return res.status(429).json({
      ok: false,
      error: "Please wait a moment and try again — a payment search is running now or has just run.",
      reason: "rate-limited",
    });
  }
  usdtSenderScanLastAt.set(uid, Date.now());

  try {
    const settings = await readSettings(db);
    const configured = usdtReceivingAddressOr503(res, settings);
    if (!configured) return;
    const { network, receivingAddress } = configured;
    if (!isValidUsdtAddress(network, senderAddress)) {
      return res.status(400).json({
        ok: false,
        error:
          network === "bep20"
            ? "The sender address is not valid — please enter a BEP20 wallet address (starting with 0x, 42 characters)."
            : "The sender address is not valid — please enter a TRC20 wallet address (starting with T).",
        reason: "invalid-sender-address",
      });
    }
    const senderIsAdmin =
      network === "bep20"
        ? senderAddress.toLowerCase() === receivingAddress.toLowerCase()
        : tronAddressEquals(senderAddress, receivingAddress);
    if (senderIsAdmin) {
      return res.status(400).json({
        ok: false,
        error: "This is the Admin's own deposit address — please enter the address of your wallet that you sent the USDT from.",
        reason: "invalid-sender-address",
      });
    }

    const candidateTxids =
      network === "bep20"
        ? await scanBep20SenderTransfers(senderAddress, receivingAddress, amount)
        : await scanTrc20SenderTransfers(senderAddress, receivingAddress, amount);

    // Oldest unused match wins; a reused tx (either flow) is skipped, and
    // the create-only record inside creditUsdtDeposit is the final guard
    // against double credit under races.
    for (const txid of candidateTxids.slice(0, 20)) {
      try {
        const depositRef = await creditUsdtDeposit(admin, db, uid, network, txid, amount, {
          verifyMethod: "sender-address",
          senderAddress,
        });
        return res.json({
          ok: true,
          paid: true,
          status: "approved",
          amount,
          paymentId: depositRef.id,
          txid,
          network,
        });
      } catch (err) {
        if (
          err instanceof ApiError && err.reason === "txid-reused" ||
          err && (err.code === 6 || /already exists/i.test(err.message || ""))
        ) {
          continue;
        }
        throw err;
      }
    }

    throw new ApiError(
      404,
      "Payment not found — please check the amount and sender address. If you have just sent it, please try again after a few minutes. If you sent it from Binance/an exchange, please use the txid method. No amount was credited.",
      "payment-not-found"
    );
  } catch (err) {
    return sendApiError(res, err, "usdt-verify-deposit-by-sender");
  }
});

// Derive the hot wallet address from the env private key (never logged).
function deriveHotWalletAddress(network) {
  const key = process.env.USDT_HOT_WALLET_PRIVATE_KEY;
  if (!key) return "";
  try {
    if (network === "bep20") {
      const { Wallet } = require("ethers");
      return new Wallet(key.trim()).address;
    }
    return getTronWeb().address.fromPrivateKey(key.trim().replace(/^0x/i, ""));
  } catch (err) {
    return "";
  }
}

function sanitizeChainError(err) {
  let message = (err && (err.shortMessage || err.message)) || "Send failed";
  const key = process.env.USDT_HOT_WALLET_PRIVATE_KEY;
  if (key) message = message.split(key.trim()).join("[redacted]");
  return String(message).slice(0, 300);
}

// Read-only hot wallet balances; throws ApiError(400) when USDT or gas is
// not enough (before any debit).
async function checkHotWalletFunds(network, hotAddress, amount) {
  if (network === "bep20") {
    const { JsonRpcProvider, Contract, parseUnits, formatEther } = require("ethers");
    const provider = new JsonRpcProvider(
      process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org"
    );
    const contract = new Contract(USDT_BEP20_CONTRACT, ERC20_ABI, provider);
    let usdtBalance;
    let bnbBalance;
    try {
      [usdtBalance, bnbBalance] = await Promise.all([
        contract.balanceOf(hotAddress),
        provider.getBalance(hotAddress),
      ]);
    } catch (err) {
      throw new ApiError(502, "Could not reach the BSC network. Please try again.", "chain-unreachable");
    }
    if (usdtBalance < parseUnits(amount.toFixed(2), 18)) {
      throw new ApiError(
        400,
        "Auto withdraw is temporarily unavailable (hot wallet USDT is low). " +
          "No amount was deducted — try manual withdrawal or contact admin.",
        "hot-wallet-low"
      );
    }
    // Rough gas need: ~65k gas; require a small BNB float on top of zero.
    let gasPrice = 0n;
    try {
      const feeData = await provider.getFeeData();
      gasPrice = feeData.gasPrice || 0n;
    } catch (err) {
      gasPrice = 0n;
    }
    const gasNeed = gasPrice > 0n ? gasPrice * 100000n : parseUnits("0.0005", 18);
    if (bnbBalance < gasNeed) {
      throw new ApiError(
        400,
        "Auto withdraw is temporarily unavailable (hot wallet BNB for gas is low: " +
          formatEther(bnbBalance) +
          " BNB). No amount was deducted — contact admin.",
        "hot-wallet-gas-low"
      );
    }
    return;
  }
  const tronWeb = getTronWeb();
  let usdtBalance;
  let trxBalanceSun;
  let energyAvailable = 0;
  try {
    const contract = await tronWeb.contract().at(USDT_TRC20_CONTRACT);
    usdtBalance = BigInt((await contract.balanceOf(hotAddress).call()).toString());
    trxBalanceSun = BigInt(await tronWeb.trx.getBalance(hotAddress));
    try {
      const resources = await tronWeb.trx.getAccountResources(hotAddress);
      energyAvailable = Math.max(
        0,
        Number(resources.EnergyLimit || 0) - Number(resources.EnergyUsed || 0)
      );
    } catch (err) {
      energyAvailable = 0;
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, "Could not reach the Tron network. Please try again.", "chain-unreachable");
  }
  if (usdtBalance < BigInt(Math.round(amount * 100)) * 10000n) {
    throw new ApiError(
      400,
      "Auto withdraw is temporarily unavailable (hot wallet USDT is low). " +
        "No amount was deducted — try manual withdrawal or contact admin.",
      "hot-wallet-low"
    );
  }
  // TRC20 transfer burns energy; without staked energy it is paid in TRX.
  if (energyAvailable < 30000 && trxBalanceSun < 1000000n) {
    throw new ApiError(
      400,
      "Auto withdraw is temporarily unavailable (hot wallet TRX/energy for fees is low). " +
        "No amount was deducted — contact admin.",
      "hot-wallet-gas-low"
    );
  }
}

// Send USDT from the hot wallet. Returns { txHash, confirmed }.
// Throws with err.txHash set when broadcast happened but confirmation is
// unknown — caller must NOT refund in that case.
async function sendUsdtFromHotWallet(network, toAddress, amount) {
  const key = process.env.USDT_HOT_WALLET_PRIVATE_KEY.trim();
  if (network === "bep20") {
    const { JsonRpcProvider, Wallet, Contract, parseUnits } = require("ethers");
    const provider = new JsonRpcProvider(
      process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org"
    );
    const wallet = new Wallet(key, provider);
    const contract = new Contract(USDT_BEP20_CONTRACT, ERC20_ABI, wallet);
    const txResponse = await contract.transfer(toAddress, parseUnits(amount.toFixed(2), 18));
    try {
      const receipt = await txResponse.wait(1);
      if (receipt && receipt.status === 0) {
        const failed = new Error("On-chain transfer failed.");
        failed.definitiveFailure = true;
        throw failed;
      }
      return { txHash: txResponse.hash, confirmed: true };
    } catch (err) {
      if (err.definitiveFailure) throw err;
      err.txHash = txResponse.hash;
      throw err;
    }
  }
  const tronWeb = getTronWeb();
  tronWeb.setPrivateKey(key.replace(/^0x/i, ""));
  const contract = await tronWeb.contract().at(USDT_TRC20_CONTRACT);
  const txHash = await contract
    .transfer(toAddress, Math.round(amount * 100) * 10000)
    .send({ feeLimit: 100000000 });
  // Best-effort confirmation check; unknown != failed.
  try {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const info = await tronWeb.trx.getTransactionInfo(txHash);
    const result = info && info.receipt && info.receipt.result;
    if (result && result !== "SUCCESS") {
      const failed = new Error("On-chain transfer failed (" + result + ").");
      failed.definitiveFailure = true;
      throw failed;
    }
    return { txHash, confirmed: Boolean(result) };
  } catch (err) {
    if (err.definitiveFailure) throw err;
    return { txHash, confirmed: false };
  }
}

// POST /api/usdt/auto-withdraw
// Body: { amount, address, clientRequestId? }
// Pre-checks everything (upgrade gate, balance, hot wallet USDT + gas)
// before debiting. Then debit + withdraws doc (processing) in one
// transaction, send on-chain, mark approved with txHash. Definitive send
// failure refunds in full; broadcast-but-unconfirmed never refunds.
app.post("/api/usdt/auto-withdraw", async (req, res) => {
  const ctx = requireAdmin(res, "USDT auto withdraw");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  const body = req.body || {};
  const amount = round2(Number(body.amount));
  const address = isNonEmptyString(body.address) ? body.address.trim() : "";
  const clientRequestId = isNonEmptyString(body.clientRequestId)
    ? body.clientRequestId.trim()
    : "";
  if (!Number.isFinite(amount) || amount <= 0 || !address) {
    return res.status(400).json({
      ok: false,
      error: "Expected { amount: number > 0, address: string }.",
    });
  }
  if (clientRequestId && !/^[A-Za-z0-9_-]{1,64}$/.test(clientRequestId)) {
    return res.status(400).json({ ok: false, error: "Invalid clientRequestId." });
  }

  try {
    const settings = await readSettings(db);
    const network = usdtNetwork(settings);
    const hotAddress = isNonEmptyString(settings.usdtHotWalletAddress)
      ? settings.usdtHotWalletAddress.trim()
      : "";
    if (!process.env.USDT_HOT_WALLET_PRIVATE_KEY || !hotAddress) {
      return res.status(503).json({
        ok: false,
        error:
          "USDT auto withdraw is not configured yet. Manual withdrawal is still available.",
        reason: "usdt-auto-withdraw-not-configured",
      });
    }
    const derived = deriveHotWalletAddress(network);
    const addressMatches =
      network === "bep20"
        ? derived.toLowerCase() === hotAddress.toLowerCase()
        : tronAddressEquals(derived, hotAddress);
    if (!derived || !addressMatches) {
      console.error(
        "USDT auto withdraw: hot wallet key/address mismatch (settings address " +
          hotAddress +
          ", derived " +
          (derived || "invalid key") +
          "). Refusing to send."
      );
      return res.status(503).json({
        ok: false,
        error:
          "USDT auto withdraw is misconfigured (hot wallet address does not match the server key). Contact admin.",
        reason: "hot-wallet-mismatch",
      });
    }
    if (!isValidUsdtAddress(network, address)) {
      return res.status(400).json({
        ok: false,
        error:
          network === "bep20"
            ? "Invalid BEP20 wallet address (expected 0x + 40 hex characters)."
            : "Invalid TRC20 wallet address (expected a T... address).",
      });
    }
    const autoMin = num(settings.usdtAutoWithdrawMin, 1);
    if (amount < autoMin) {
      return res.status(400).json({
        ok: false,
        error: "Minimum auto withdrawal is " + money(autoMin) + ".",
        reason: "below-minimum",
      });
    }

    // Dedupe pre-check (also enforced create-only inside the transaction).
    const withdrawRef = clientRequestId
      ? db.collection("withdraws").doc("auto_" + uid + "_" + clientRequestId)
      : db.collection("withdraws").doc();
    if (clientRequestId) {
      const existing = await withdrawRef.get();
      if (existing.exists) {
        const data = existing.data();
        return res.json({
          ok: data.status !== "failed",
          duplicate: true,
          status: data.status || "processing",
          amount: round2(num(data.amount, amount)),
          txHash: data.txHash || "",
          withdrawalId: withdrawRef.id,
        });
      }
    }

    const userSnap = await db.collection("users").doc(uid).get();
    if (!userSnap.exists) throw new ApiError(404, "Member account not found.");
    const member = userSnap.data();
    if (member.upgradeStatus !== true && member.isAdmin !== true) {
      throw new ApiError(
        403,
        "Upgrade your account first to withdraw.",
        "upgrade-first"
      );
    }
    if (num(member.mainBalance, 0) < amount) {
      throw new ApiError(400, "Your balance is not enough for this withdrawal.", "insufficient-balance");
    }

    await checkHotWalletFunds(network, hotAddress, amount);

    // Debit + processing record in one transaction.
    const debit = await db.runTransaction(async (tx) => {
      if (clientRequestId) {
        const existing = await tx.get(withdrawRef);
        if (existing.exists) return { duplicate: true, data: existing.data() };
      }
      const userDataByUid = new Map();
      const memberData = await txReadUser(tx, db, userDataByUid, uid);
      if (!memberData) throw new ApiError(404, "Member account not found.");
      if (memberData.upgradeStatus !== true && memberData.isAdmin !== true) {
        throw new ApiError(403, "Upgrade your account first to withdraw.", "upgrade-first");
      }
      if (num(memberData.mainBalance, 0) < amount) {
        throw new ApiError(400, "Your balance is not enough for this withdrawal.", "insufficient-balance");
      }
      const deltas = new Map();
      addDelta(deltas, uid, -amount);
      txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);
      const doc = {
        uid,
        amount,
        method: "Binance USDT",
        account: address,
        status: "processing",
        autoWithdraw: true,
        network,
        createdAt: serverTimestamp(admin),
        updatedAt: serverTimestamp(admin),
      };
      if (clientRequestId) tx.create(withdrawRef, doc);
      else tx.set(withdrawRef, doc);
      return { duplicate: false };
    });
    if (debit.duplicate) {
      const data = debit.data || {};
      return res.json({
        ok: data.status !== "failed",
        duplicate: true,
        status: data.status || "processing",
        amount: round2(num(data.amount, amount)),
        txHash: data.txHash || "",
        withdrawalId: withdrawRef.id,
      });
    }

    // Send on-chain (outside any transaction).
    let sent;
    try {
      sent = await sendUsdtFromHotWallet(network, address, amount);
    } catch (sendErr) {
      if (sendErr.txHash && !sendErr.definitiveFailure) {
        // Broadcast but unconfirmed: keep the debit, flag for admin check.
        await withdrawRef
          .update({
            txHash: sendErr.txHash,
            errorNote: "Broadcast but confirmation unknown: " + sanitizeChainError(sendErr),
            updatedAt: serverTimestamp(admin),
          })
          .catch(() => {});
        return res.status(202).json({
          ok: false,
          status: "processing",
          amount,
          txHash: sendErr.txHash,
          withdrawalId: withdrawRef.id,
          error:
            "Withdrawal was sent but confirmation is not known yet. Do not retry — " +
            "check the transaction hash or contact admin.",
          reason: "send-unconfirmed",
        });
      }
      // Definitive failure: refund in full.
      const pushQueue = [];
      await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(withdrawRef);
        if (!freshSnap.exists || freshSnap.data().status !== "processing") return;
        const userDataByUid = new Map();
        const memberData = await txReadUser(tx, db, userDataByUid, uid);
        if (memberData) {
          const deltas = new Map();
          addDelta(deltas, uid, amount);
          txApplyBalanceDeltas(tx, db, admin, userDataByUid, deltas);
        }
        tx.update(withdrawRef, {
          status: "failed",
          errorNote: sanitizeChainError(sendErr),
          updatedAt: serverTimestamp(admin),
        });
        txNotify(
          tx, db, admin, uid,
          "Withdrawal failed",
          "Your auto withdrawal of " + money(amount) +
            " could not be sent. The amount was returned to your balance.",
          pushQueue
        );
      });
      await flushPushQueue(admin, db, pushQueue);
      console.error("USDT auto withdraw send failed (refunded):", sanitizeChainError(sendErr));
      return res.status(502).json({
        ok: false,
        status: "failed",
        amount,
        withdrawalId: withdrawRef.id,
        error:
          "Withdrawal could not be sent. The amount was returned to your balance. Please try again later.",
        reason: "send-failed",
      });
    }

    const pushQueue = [];
    await db.runTransaction(async (tx) => {
      tx.update(withdrawRef, {
        status: "approved",
        txHash: sent.txHash,
        sentAt: serverTimestamp(admin),
        reviewedAt: serverTimestamp(admin),
        reviewedBy: "usdt-auto",
        updatedAt: serverTimestamp(admin),
      });
      txNotify(
        tx, db, admin, uid,
        "Withdrawal sent",
        money(amount) + " USDT sent to your wallet. Transaction: " + sent.txHash,
        pushQueue
      );
    });
    await flushPushQueue(admin, db, pushQueue);
    return res.json({
      ok: true,
      status: "approved",
      amount,
      txHash: sent.txHash,
      withdrawalId: withdrawRef.id,
      network,
    });
  } catch (err) {
    return sendApiError(res, err, "usdt-auto-withdraw");
  }
});

// ---------------------------------------------------------------------------
// Announcement push (client writes the in-app announcement doc itself,
// then calls this to push to every member with an FCM token)
// ---------------------------------------------------------------------------

// POST /api/push/announcement  Body: { title, message } — admin only.
app.post("/api/push/announcement", async (req, res) => {
  const ctx = requireAdmin(res, "Announcement push");
  if (!ctx) return;
  const { admin, db } = ctx;

  const uid = await authenticate(req, res, admin);
  if (!uid) return;

  const title = isNonEmptyString(req.body && req.body.title) ? req.body.title.trim() : "";
  const message = isNonEmptyString(req.body && req.body.message)
    ? req.body.message.trim()
    : "";
  if (!title || !message || title.length > 200 || message.length > 1000) {
    return res.status(400).json({
      ok: false,
      error: "Expected { title, message } (title <= 200 chars, message <= 1000 chars).",
    });
  }

  try {
    const callerSnap = await db.collection("users").doc(uid).get();
    const caller = callerSnap.exists ? callerSnap.data() : null;
    if (!caller || caller.isAdmin !== true) {
      throw new ApiError(403, "Only admin accounts can send announcements.");
    }
    const usersSnap = await db.collection("users").limit(5000).get();
    const entries = [];
    usersSnap.forEach((doc) => {
      const token = doc.data().fcmToken;
      if (isNonEmptyString(token)) entries.push({ uid: doc.id, token });
    });
    const result = await sendPushToTokens(admin, db, entries, title, message);
    return res.json({ ok: true, sent: result.sent, failed: result.failed });
  } catch (err) {
    return sendApiError(res, err, "push-announcement");
  }
});

// ---------------------------------------------------------------------------
// Auto-approve sweep
// (1) Pending Approval Timer (settings.autoApproveHours > 0): manual
//     deposits (never gateway) + admin-task submissions pending longer
//     than the timer are approved with the same money effects as staff
//     review. Withdrawals are NEVER auto-approved.
// (2) Poster auto-approve: pending submissions on poster tasks older than
//     task.autoApproveDays (1-7) are approved with full poster settlement.
// Safety: createdAt must parse to a real timestamp — missing/invalid is
// skipped and counted, never treated as epoch-old. Batch capped per run,
// per-item errors logged and skipped, pending guards make it idempotent.
// ---------------------------------------------------------------------------

function parseTimestampMs(value) {
  if (value == null) return null;
  if (typeof value.toMillis === "function") {
    const ms = value.toMillis();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Seconds vs milliseconds: realistic ms timestamps exceed 1e11.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return parseTimestampMs(asNumber);
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof value === "object" && typeof value.seconds === "number") {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
  }
  return null;
}

let sweepRunning = false;

async function runAutoApproveSweep(admin, db) {
  if (sweepRunning) return;
  sweepRunning = true;
  const summary = {
    depositsApproved: 0,
    adminSubmissionsApproved: 0,
    posterSubmissionsApproved: 0,
    skippedInvalidCreatedAt: 0,
    skippedAlreadyReviewed: 0,
    errors: 0,
  };
  try {
    const settings = await readSettings(db);
    const now = Date.now();
    const autoApproveHours = num(settings.autoApproveHours, 0);
    const taskCache = new Map();
    async function readTask(taskId) {
      if (!taskCache.has(taskId)) {
        const snap = await db.collection("tasks").doc(taskId).get();
        taskCache.set(taskId, snap.exists ? snap.data() : null);
      }
      return taskCache.get(taskId);
    }

    async function approveOne(label, settle) {
      const pushQueue = [];
      try {
        await db.runTransaction((tx) => settle(tx, pushQueue));
        await flushPushQueue(admin, db, pushQueue);
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.reason === "already-reviewed") {
          summary.skippedAlreadyReviewed += 1;
        } else {
          summary.errors += 1;
          console.error("auto-approve sweep:", label, "failed:", err.message);
        }
        return false;
      }
    }

    // (1a) Manual deposits past the Pending Approval Timer.
    if (autoApproveHours > 0) {
      const cutoff = now - autoApproveHours * 60 * 60 * 1000;
      const depositsSnap = await db
        .collection("deposits")
        .where("status", "==", "pending")
        .limit(200)
        .get();
      let processed = 0;
      for (const doc of depositsSnap.docs) {
        if (processed >= 50) break;
        const deposit = doc.data();
        const isGateway =
          Boolean(deposit.gateway) ||
          deposit.autoDeposit === true ||
          deposit.source === "gateway";
        if (isGateway) continue; // gateway deposits verify with the gateway
        const createdMs = parseTimestampMs(deposit.createdAt);
        if (createdMs == null) {
          summary.skippedInvalidCreatedAt += 1;
          continue;
        }
        if (createdMs > cutoff) continue;
        processed += 1;
        const done = await approveOne("deposit " + doc.id, (tx, pushQueue) =>
          staffReviewTx(tx, admin, db, {
            kind: "deposit",
            id: doc.id,
            decision: "approve",
            actorUid: "system",
            pushQueue,
          })
        );
        if (done) summary.depositsApproved += 1;
      }
    }

    // (1b) + (2) Pending submissions: admin tasks use the timer, poster
    // tasks use their own autoApproveDays. Needs-revise submissions are
    // never swept (query is status == "pending" only, and the settle
    // transactions re-check pending before approving).
    const submissionsSnap = await db
      .collection("task_submissions")
      .where("status", "==", "pending")
      .limit(200)
      .get();
    let adminProcessed = 0;
    let posterProcessed = 0;
    for (const doc of submissionsSnap.docs) {
      const submission = doc.data();
      if (!submission.taskId) continue;
      const task = await readTask(submission.taskId);
      if (!task) continue;
      const createdMs = parseTimestampMs(submission.createdAt);
      if (createdMs == null) {
        summary.skippedInvalidCreatedAt += 1;
        continue;
      }
      if (!task.postedBy) {
        if (autoApproveHours <= 0 || adminProcessed >= 50) continue;
        if (createdMs > now - autoApproveHours * 60 * 60 * 1000) continue;
        adminProcessed += 1;
        const done = await approveOne("admin submission " + doc.id, (tx, pushQueue) =>
          staffReviewTx(tx, admin, db, {
            kind: "submission",
            id: doc.id,
            decision: "approve",
            actorUid: "system",
            pushQueue,
          })
        );
        if (done) summary.adminSubmissionsApproved += 1;
      } else {
        const days = Math.floor(num(task.autoApproveDays, 0));
        if (days < 1 || days > 7 || posterProcessed >= 50) continue;
        if (createdMs > now - days * 24 * 60 * 60 * 1000) continue;
        posterProcessed += 1;
        const done = await approveOne("poster submission " + doc.id, (tx, pushQueue) =>
          posterSettleTx(tx, admin, db, {
            submissionId: doc.id,
            decision: "approve",
            actorUid: "system",
            pushQueue,
          })
        );
        if (done) summary.posterSubmissionsApproved += 1;
      }
    }
  } catch (err) {
    summary.errors += 1;
    console.error("auto-approve sweep failed:", err.message);
  } finally {
    sweepRunning = false;
    console.log("auto-approve sweep:", JSON.stringify(summary));
  }
}

function startAutoApproveSweep() {
  const raw = process.env.AUTO_APPROVE_SWEEP_MINUTES;
  const minutes = raw == null || raw === "" ? 15 : Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    console.log("Auto-approve sweep disabled (AUTO_APPROVE_SWEEP_MINUTES=0).");
    return;
  }
  if (!getAdmin()) {
    console.warn(
      "Auto-approve sweep disabled: no service account (" + adminInitError + ")."
    );
    return;
  }
  const admin = require("firebase-admin");
  const db = admin.firestore();
  const first = setTimeout(() => runAutoApproveSweep(admin, db), 30000);
  if (first.unref) first.unref();
  const interval = setInterval(
    () => runAutoApproveSweep(admin, db),
    minutes * 60 * 1000
  );
  if (interval.unref) interval.unref();
  console.log(
    "Auto-approve sweep on: first run in 30s, then every " + minutes + " minute(s)."
  );
}

// Best-effort startup check that the env hot-wallet key matches the
// settings address. The auto-withdraw endpoint re-checks before sending.
async function checkHotWalletAtStartup() {
  if (!process.env.USDT_HOT_WALLET_PRIVATE_KEY) return;
  if (!getAdmin()) {
    console.warn(
      "USDT hot wallet key is set but there is no service account — " +
        "key/address check deferred until both are configured."
    );
    return;
  }
  try {
    const admin = require("firebase-admin");
    const settings = await readSettings(admin.firestore());
    const network = usdtNetwork(settings);
    const hotAddress = isNonEmptyString(settings.usdtHotWalletAddress)
      ? settings.usdtHotWalletAddress.trim()
      : "";
    if (!hotAddress) {
      console.warn(
        "USDT hot wallet key is set but settings.usdtHotWalletAddress is empty — " +
          "set it in Admin Settings (auto withdraw stays off until then)."
      );
      return;
    }
    const derived = deriveHotWalletAddress(network);
    const matches =
      network === "bep20"
        ? derived.toLowerCase() === hotAddress.toLowerCase()
        : tronAddressEquals(derived, hotAddress);
    if (matches) {
      console.log("USDT hot wallet ready (" + network + ", " + hotAddress + ").");
    } else {
      console.error(
        "USDT hot wallet MISMATCH: settings address " +
          hotAddress +
          " does not match the env key (derived " +
          (derived || "invalid key") +
          "). Auto withdraw will refuse until fixed."
      );
    }
  } catch (err) {
    console.error("USDT hot wallet startup check failed:", err.message);
  }
}


// Unknown API routes: JSON 404 (never the SPA shell).
app.use("/api/", (req, res) => {
  res.status(404).json({ ok: false, error: "Unknown API endpoint." });
});

// ---------------------------------------------------------------------------
// Static frontend + SPA fallback
// ---------------------------------------------------------------------------
app.use(express.static(path.join(__dirname, "public"), { index: "index.html" }));
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log("Go Earn Vehari standalone listening on port " + PORT);
  startAutoApproveSweep();
  checkHotWalletAtStartup();
  if (!getAdmin()) {
    console.warn(
      "Note: " +
        adminInitError +
        " — app runs, but the /api settlement endpoints will return 503 until it is set."
    );
  }
});
