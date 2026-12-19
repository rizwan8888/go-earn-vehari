# Go Earn Vehari — Standalone Version

Maqsad: Go Earn Vehari app ka standalone version jo Rizwan apni domain/hosting par live kar sake (public link, asal users sign up kar saken). Muse wali app waisi hi chalti rahegi; ye usi ka deployable version hai. Firebase project wahi: **go-ea-6249d** — users, tasks aur data wohi Firestore se chalega, dono versions ek hi data share karenge.

Shuru: 2026-12-09, Rizwan ke kehne par ("Standalone version banao").

## Architecture

- **Server:** Node.js + Express, ek hi server frontend bhi serve karega aur API bhi.
- **Frontend:** Vanilla JS single-page app (koi build step nahi — kahin bhi deploy asaan). Sky-blue theme, dark mode, mobile-first full-screen layout, bottom menu (Home / Tasks / Wallet / Team / Admin), 3-dot menu.
- **Firebase:** Browser seedha Firebase Auth + Firestore se baat karega (Muse wala relay yahan nahi chahiye). Server par firebase-admin (service account sirf env var se, code mein kabhi nahi) un kaamon ke liye jo doosre user ke paisay move karte hain.
- **Config:** `.env` file se (`.env.example` saath). Firebase web config, service account, port. Secrets code/chat mein nahi.
- **Deploy:** Dockerfile + README (VPS / Render / Railway). Domain/hosting ka faisla deploy ke waqt Rizwan karega.

## Firestore data model (maujooda, rules published hain)

- `users/{uid}`: createdAt, email, fcmToken, isAdmin, isEmployee, mainBalance, name, referralCode, referredBy, upgradeStatus
- `tasks/{id}`: title, description, image, reward, status, postedBy ("" = admin task), category ("sign-up" | "app-install" | "cashback" | "social-media" | "other"; purana "app-signup" = Sign Up, missing/unknown = other), taskSteps[], proof requirements (Proof 1..n, type screenshot/text), workerCount, maxPos, autoApproveDays, commissionHold / escrow fields (poster tasks)
- `task_submissions/{id}`: screenshotUrl, text proof, status (pending/approved/rejected), taskId, uid
- `deposits/{id}`: amount, method, screenshotUrl/reference, status, uid
- `withdraws/{id}`: account, amount, method, status, uid
- `upgrades/{id}`: amount, method (mainBalance), status, uid — create-only record `mainBalance_<uid>` double-charge rokne ke liye
- `referrals/{id}`: referredUid, referrerUid, referred name/email, reward, status (pending/credited), kind (signup/commission)
- `notifications/{id}`: message, read, title, uid ("" = sab ke liye)
- `job_templates/{id}`: ownerUid, kind (poster/admin), post-form values (title, description, steps, proofs, category, workers, reward, maxPos, autoApprove)
- `settings/app`: minWithdrawal 1, upgradeFee 1, referralBonus 1, autoApproveHours, autoLogoutMinutes, app link, AdSense IDs, gateway/USDT/FCM config (secrets server-side)

## Money rules (badalna nahi)

- Currency dollars. Minimum withdrawal $1, upgrade fee $1, referral bonus $1 (referred user upgrade kare to referrer ko, ek baar), platform fee $1.
- Non-upgraded user tasks kar sakta hai, withdrawal par "Upgrade first" popup; admin exempt.
- Referral commission: referred user ki task earning ka 10%.
- Poster task: 1–10000 workers, poster-chosen reward $0.10–$5.00/worker (default $0.10), Max Pos 1–50 (default 1), auto-approve 1–7 din. Posting par full hold: count×reward + platform fee + count×10% max commission (cents math). **Har poster ke pehle 10 tasks par platform fee $0** (counter `users.posterTasksPosted`, posting transaction mein barhta hai — delete karne se quota reset nahi hota; counter na ho to maujooda tasks gin kar seed hota hai), 11th se $1 fee (25 workers × $0.10 fee ke saath = $3.75, baghair fee = $2.75; 25 × $1 baghair fee = $27.50; 10 × $5 fee ke saath = $56.00). Task doc par asal `platformFee` (0 ya 1) save hota hai. Approval par commission held pool se; referrer na ho to woh hissa poster ko wapas. Reject par reward+commission held rehta hai, slot free. Close/delete par unspent refund, charged fee wapas nahi.
- Admin task: reward $0–$55 admin choose kare, workers 1–10000 (default 1), Max Pos 1, koi hold/fee nahi, approval par reward credit, chosen workers approve honay par task close.
- Manual withdrawal: admin approval ke baad 7 business days, koi timer auto-pay nahi.
- Upgrade sirf ek baar: charge se pehle live record check, already upgraded par fee nahi katni (double-charge bug 2026-12-08 fix hua tha, yahan bhi wahi guard).

## Phases

### Phase 1 — Core (pehle ye)
- Project skeleton: Express server, static frontend shell, .env.example, Dockerfile, README
- Firebase Auth: Email/Password sign up + login, forgot password (Google sign-in baad mein, domain authorize karna hoga)
- Sign-up par users document + referral code generate, ?ref= code prefill, referral record server se (fbRecordReferral jaisa endpoint)
- Home: balance card (★ Upgraded badge upgraded par), stats (Tasks done / Pending / Referrals — Referrals tap se Team), Today's tasks, Notifications (Upgrade card Home/Wallet par nahi hai — upgrade 3-dot menu se hota hai)
- Tasks: list, category filter chips (All / Sign Up / App Install / Cashback / Social Media / Other, counts), task card (reward, workers/slots, category badge, steps), proof submit sheet (screenshot upload + text proof, proof requirements ke mutabiq), My submissions status filter (All/Pending/Approved/Rejected)
- Wallet: balance, manual deposit request (Easypaisa/Binance USDT + screenshot/reference), withdrawal request (upgrade gate + popup), upgrade $1 from balance, deposit/withdraw history
- Team: referral code + link share/copy, My referrals list (upgrade filter + search, email pura dikhe)
- 3-dot menu: tabs, Upgrade (green ✓ upgraded par), Settings (dark mode), Log out

### Phase 2 — Poster + Admin
- Poster: Post a Task (steps section, required proofs, job settings, category, escrow hold), My Jobs (status + category filter, search, sort), submissions review (approve/reject, server settlement endpoint), full edit (title/category/steps/proofs/workers/reward, escrow adjustment; Detail field hata diya gaya hai — nayi tasks mein description khaali save hota hai, purani tasks ka detail submit page par dikhta rahega), close early, repost, delete
- Admin: Post a Task (admin rules), review queues (submissions/deposits/withdrawals, status filters), All submissions/Proofs, Users list (upgrade filter + search, balance adjust, make/remove employee), Settings (fees, timers, appearance), announcement notification
- Employee role: task submission review + Admin templates (read-only, template jaisa task post, edit nahi); deposits/withdrawals review sirf Admin
- My Job Templates: poster + admin (NEW TEMPLATE, list count/sort/search, use/edit/delete, save-as-template tick + job menu)
- Server settlement endpoints: poster settle, upgrade bonus settle, staff review

### Phase 3 — Payments + polish
- Deposit/Withdraw sirf do methods (2026-12-17): USDT (BEP20) on-chain verify (txid ya amount+sender) aur Easypaisa manual. Binance Pay / Easypaisa auto gateway aur TRC20 band hain (code dormant; purani pending gateway payment verify ho sakti hai, purani history/Admin review waisa hi)
- USDT auto withdraw (hot wallet, env-only private key, chhota float warning)
- FCM push notifications (service account + VAPID)
- AdSense banner slots (IDs settings se)
- Auto-approve timers (server-side sweep), auto-logout setting
- Deploy guide: domain + hosting steps, Firebase authorized domain, rules pehle se published hain

## Notes
- Har phase ke baad server chala kar verify karna hai (pages load, login flow, koi console error nahi).
- Asal paisay wala koi test live account par nahi karna baghair Rizwan ki ijazat ke.
- Secrets (service account, gateway keys, hot wallet key) kabhi code, chat ya git mein nahi — sirf server ki .env mein, Rizwan khud dalega.

## Phase 1 status (2026-12-09 — Core ban gaya)

Banaya gaya:
- `server.js` — Express: `public/` static serve + `/api/health` + `POST /api/record-referral`
  (ID token verify, referral code resolve, pending sign-up record, dedupe).
  Service account sirf `FIREBASE_SERVICE_ACCOUNT_JSON` env se; na ho to endpoint
  saaf 503 error deta hai, baaki app chalti hai.
- `public/index.html`, `public/styles.css`, `public/app.js`, `public/firebase-config.js`
  (public web config go-ea-6249d ki, comment ke saath kahan badalna hai).
  Vanilla JS SPA, sky-blue theme, dark mode toggle (device par save), mobile-first,
  bottom menu Home/Tasks/Wallet/Team (+ Admin placeholder sirf isAdmin ko),
  3-dot menu (tabs, Upgrade green ✓ upgraded par, Refresh, Dark Mode, Log out).
- Auth: Email/Password sign up + login + forgot password. Sign-up par users
  document (referralCode generate, `?ref=` prefill, mainBalance 0,
  upgradeStatus false) aur referral code ho to server record-referral call.
- Home: balance card (★ Upgraded badge upgraded par), stats (Tasks done /
  Pending / Referrals — Referrals tap se Team), Today's tasks,
  Notifications (apni wali tap par read). Upgrade card Home/Wallet par
  nahi hai — upgrade 3-dot menu ★ Upgrade se hota hai (green ✓ upgraded par).
- Tasks: live list, category chips All/Sign Up/App Install/Cashback/Social Media/Other counts ke saath
  (missing category = Other), task card (reward, workers/slots, category
  badge, numbered steps, apni positions x/y), proof sheet (screenshot
  compress karke data URL `screenshotUrl` mein, text proof, proof
  requirements enforce: screenshot/text/both), My submissions
  All/Pending/Approved/Rejected chips counts ke saath.
- Wallet: balance, manual deposit request (Easypaisa/Binance USDT, amount,
  reference/screenshot), withdrawal request (non-upgraded non-admin ko
  "Upgrade first" popup, minimum settings se warna $1; debit approval par,
  request par nahi — maujooda app jaisa), upgrade $1 double-charge guard ke
  saath (transaction mein live users doc + create-only
  `upgrades/mainBalance_<uid>` record check; already upgraded par koi charge
  nahi), combined deposit/withdraw history.
- Team: referral code, link (origin + `?ref=code`) share/copy, My referrals
  All/Upgraded/Not upgraded chips counts + naam/email search, email pura
  (mask nahi). Member doosre users doc nahi parh sakta, is liye upgraded =
  bonus record credited (Muse app wala fallback).
- Settings `settings/app` se (minWithdrawal, upgradeFee, referralBonus),
  na milen to $1 fallback.
- `package.json` (start script), `.env.example`, `Dockerfile`, `.gitignore`.

Local chala kar dekho:
```bash
cd ~/workspace/go-earn-standalone
npm install
npm start
# browser mein http://localhost:3000 kholo
```
Note: localhost par Firebase Auth ke liye `localhost` authorized domain hona
chahiye (Firebase Console → Authentication → Settings → Authorized domains;
aam tor par localhost pehle se hota hai).

Verify kiya gaya (2026-12-09): `npm install` kamyab, `node --check` teeno JS
files par pass, server boot, `GET /` 200 app shell, `/api/health` jawab,
bina service account ke `/api/record-referral` saaf 503, assets 200, unknown
API 404 JSON. Live Firestore par koi test account/write nahi kiya gaya —
asal login/data flows Rizwan ke apne login test se confirm honge.

Deploy par Rizwan ko dena hoga:
1. Domain + hosting ka faisla (VPS / Render / Railway — Dockerfile tayyar hai).
2. Server ki `.env` mein `FIREBASE_SERVICE_ACCOUNT_JSON` (khud dalega, chat mein nahi).
3. Firebase Console → Authentication → Authorized domains mein apna domain add karna.
4. Firestore Rules pehle se published hain — dobara publish ki zaroorat nahi.

Phase 1 mein jaan boojh kar nahi hai (Phase 2/3): poster/admin/templates,
review queues, settlements (poster settle, upgrade bonus $1 referrer ko,
staff review) — is liye standalone se upgrade karne par referrer bonus abhi
pay nahi hota; gateways/USDT auto, FCM, AdSense, auto-approve timers,
Google sign-in.

## Phase 2 status (2026-12-09 — Poster + Admin ban gaya)

Banaya gaya:
- **Poster:** Tasks tab se "+ Post a Task" (SproutGigs-style form: Title,
  Detail, Category App Sign Up/Other, steps section Step 1 + Add Step 10
  tak, required proofs Screenshot/Text, Job Settings workers 1–10000,
  reward $0.10–$5.00 editable, Max Pos 1–50 default 1, auto-approve 1–7 din,
  live hold total workers×reward + fee + workers×10% commission — 25 workers × $0.10 fee ke saath =
  $3.75 — balance kam ho to posting refuse, kuch write nahi hota),
  "Also save this job as a template" tick. My Jobs (status chips All
  Jobs/Running/Finished/Closed early-Hidden + category chips + search +
  sort, sab combined; menu: Edit (running task full edit — workers 1–10000, reward $0.10–$5, escrow delta ek transaction mein debit/refund, pending submissions hon to reward locked, workers approved+pending se kam nahi; band/finished aur admin task sirf title), Close early,
  Repost pre-filled naye escrow/fee ke saath, Delete, Save as Template;
  close/delete par unspent reward + leftover commission refund, fee nahi,
  pending submissions reject + worker ko notification). Poster review
  "Submissions for your tasks" (All/Pending/Approved/Rejected chips counts,
  Pending se shuru, screenshot + text proof, approve/reject server
  settlement se).
- **Admin:** Admin tab sections — Review queues (admin-task submissions,
  deposits, withdrawals; chips counts, Pending se shuru, approve/reject
  server staff-review se), Post a Task (admin rules: reward $0–$55,
  workers 1–10000, Max Pos 1, koi hold/fee nahi), My Jobs (admin tasks,
  wohi filters), Templates, All submissions/Proofs gallery (status
  filter), Users (All/Upgraded/Not upgraded chips + naam/email search,
  email pura, balance adjust note ke saath, Make/Remove employee — apna
  role change nahi hota), Settings (minWithdrawal, upgradeFee,
  referralBonus, Pending Approval Timer hours — sirf deposits + admin-task
  submissions, withdrawals kabhi nahi — autoLogoutMinutes 0=off),
  Announcement (sab users ko notification).
- **Employee:** Admin tab mein sirf admin-task submissions ki review queue
  (deposits/withdrawals review employee ko nahi milta — woh sirf Admin
  hai, server bhi employee ko refuse karta hai) aur **Templates** section
  hai — wahan sirf Admin
  ke templates read-only dikhte hain (title/category/reward/workers),
  "Post task" par confirm ke baad task bilkul template jaisa admin task
  ban kar post ho jata hai (koi field edit nahi, template create/edit/
  delete bhi nahi; values server template doc se copy karta hai, client
  se nahi). Employee-posted task par `postedByEmployeeUid` save hota
  hai, Admin My Jobs mein "Employee posted" badge dikhta hai aur admin
  ko notification jati hai. Settings/Users/Store/free-form posting
  employee ko nahi milta. Home par Employee badge. Approvals server
  staff-review se.
- **Referral list screenshots:** Admin tab mein "Referral list" section
  Admin aur Employee dono ko dikhta hai. Third-party app (maslan HiFami)
  ki referral list ka koi public API nahi, is liye Admin roz us list ka
  screenshot upload karta hai (optional title, maslan "HiFami 17 Dec";
  screenshot client par auto-compress hokar data URL banta hai, proof
  screenshots wala hi tareeqa), Employee sirf dekh sakta hai (tap par
  bara), upload/delete employee ko nahi milta. Admin sirf apna upload
  kiya screenshot delete kar sakta hai. Data server-only collection
  `referral_list_screenshots` mein hai (`GET /api/referral-list`,
  `POST /api/referral-list/upload`, `POST /api/referral-list/delete`;
  ID token + server par admin/employee check, aam user ko 403), is liye
  Firestore Rules republish nahi chahiye. Third-party password kabhi
  share nahi hota.
- **My Job Templates:** "+ NEW TEMPLATE", count, Sort by/Last updated,
  search, khaali honay par samjhane wala message; Use template (form
  pre-fill), Edit, Delete; poster templates poster rules, admin templates
  sirf admin ke liye; category/steps/proofs/workers/reward/Max Pos/
  auto-approve sab save hotay hain.
- **Server endpoints** (`server.js`, service account sirf
  `FIREBASE_SERVICE_ACCOUNT_JSON` env se; na ho to saaf 503, baaki app
  chalti hai; ID token verify + live documents re-read + transaction,
  kabhi do bar pay nahi):
  - `POST /api/poster-settle` — poster approve: worker ko task reward held
    escrow se, referrer ko 10% held commission pool se (referrer na ho
    to poster ko wapas), workers pure honay par task finished + leftover
    refund. Reject: paisay held rehte hain, slot free.
  - `POST /api/upgrade-bonus-settle` — upgrade ke baad client call karta
    hai; pending sign-up referral ho to referrer ko $1 bonus ek baar,
    dobara call par kuch nahi hota.
  - **Needs Revise flow:** poster/admin/employee review mein Approve/Reject
    ke saath **Needs Revise** button hai — wajah likhna zaroori hai, worker
    ko notification jati hai, paisa nahi hilta, slot/escrow held rehta hai.
    Worker My submissions (filter: All Tasks / Satisfied / Not Satisfied /
    Pending Rating / Needs Revise) se "Dobara proof bhejo" karke wahi
    submission update karta hai (`POST /api/resubmit-proof`, status wapas
    Pending Rating, purani wajah reviewer ko dikhti hai, auto-approve timer
    resubmit time se dobara). Approve sirf Pending Rating se hota hai;
    Needs Revise se sirf Reject ho sakta hai. Task tab tak finished/escrow
    refund nahi hota jab tak pending/revise submissions baqi hon, aur
    auto-approve sweep Needs Revise ko kabhi approve nahi karti.
  - `GET /api/employee/admin-templates` + `POST /api/employee/post-template`
    — employee/admin: admin templates read-only list aur template se
    bilkul waisa hi admin task post (server-side copy, template owner
    admin hona lazmi, aam user refuse).
  - `POST /api/staff-review` — employee/admin review: admin-task
    submission (worker reward + referrer 10% admin balance se; admin
    balance kam ho to refuse, kuch change nahi). Deposit/withdrawal
    review sirf admin (employee direct call kare to bhi 403): manual
    deposit credit (gateway/auto deposit yahan refuse — Phase 3),
    withdrawal approval par debit (balance kam ho to refuse; payment
    7 business days).

Local chala kar dekho: wohi Phase 1 walay steps (`npm install`, `npm start`,
http://localhost:3000).

Verify kiya gaya (2026-12-09): `node --check` server + frontend pass,
`npm install` kamyab, server boot, `GET /`, `/app.js`, `/styles.css`,
`/firebase-config.js` sab 200, `/api/health` phase 2 jawab, bina service
account ke teeno naye endpoints + record-referral saaf 503 JSON, malformed
JSON par 400, unknown API 404. Live Firestore par koi test account/write
nahi kiya gaya.

Deploy par Rizwan ko dena hoga (Phase 1 jaisa hi, kuch naya nahi):
1. Domain + hosting ka faisla (Dockerfile tayyar hai).
2. Server ki `.env` mein `FIREBASE_SERVICE_ACCOUNT_JSON` khud dalna
   (settlements is ke baghair 503 dein ge, baaki app chalegi).
3. Firebase Authorized domains mein apna domain add karna.
4. Firestore Rules pehle se published hain — dobara publish nahi chahiye.

Known gaps: asal login/data flows (real balance se posting, poster/staff
settlement, employee queues, template CRUD asal Rules ke saath) Rizwan ke
login test se confirm honge. Auto-approve sweep aur Pending Approval Timer
sweep Phase 3 mein hain — abhi settings sirf save/display hoti hain.
Deleted task ki submissions denormalized title ke saath rehti hain. Staff
collections admin/employee ke liye poori load hoti hain (abhi ke scale par
theek, baad mein pagination). Gateways/USDT auto, FCM, AdSense, Google
sign-in Phase 3.

## Phase 3 status (2026-12-09 — Payments + push + sweep, server side)

Server (`server.js`) mein banaya gaya; Wallet/Admin UI client side alag
report hogi. Money rules wohi hain jo upar likhe hain — kuch change nahi.
Sab secrets sirf env vars se (`.env.example` dekho), code/chat mein nahi.

- **Config/health:** `GET /api/health` ab phase 3. `GET /api/config`
  (bina login) sirf booleans deta hai: `binancePayConfigured`,
  `easypaisaConfigured`, dono ke test-mode flags,
  `usdtAutoWithdrawConfigured` (env key + settings hot address dono hon
  to true), `serviceAccountConfigured`. Secret values kabhi nahi jate.
- **Settings fields** (`settings/app`, Admin Settings se): `pkrRate`
  (PKR per $1), `usdtNetwork` (`bep20` default / `trc20`),
  `usdtReceivingAddress`, `usdtHotWalletAddress`,
  `usdtAutoWithdrawMin` (default $1), `fcmVapidKey`,
  `adsensePublisherId`, `adsenseSlotId`.
- **Gateway auto deposit** — `POST /api/gateway/create-payment`
  `{gateway:"binance-pay"|"easypaisa", amount, phone?}` aur
  `POST /api/gateway/verify-payment` `{paymentId}` (sirf owner).
  Binance Pay amount USD hai (USDT 1:1, checkout URL + QR milta hai);
  Easypaisa amount PKR hai, credit `amount / pkrRate` USD, phone
  (03xxxxxxxxx) lazmi hai kyunki payment request usi number par jati
  hai, pkrRate set na ho to saaf 400 error. Gateway configured na ho to
  503 `gateway-not-configured` aur **koi deposit doc nahi banta**.
  Credit sirf tab hota hai jab server khud gateway se query karke PAID
  confirm kare aur amount recorded amount se match kare (USD 1 cent
  tak, PKR exact); mismatch par 409, koi credit nahi. Dobara verify par
  double credit nahi. Binance Pay: HMAC-SHA512 signed requests
  `bpay.binanceapi.com` par (`/binancepay/openapi/v2/order` +
  `/order/query`). **Binance ka koi documented sandbox host nahi** —
  `BINANCE_PAY_TEST_MODE=true` sirf order id par TEST prefix lagata hai,
  asal merchant keys phir bhi chahiye, fake success kabhi nahi.
  Easypaisa: Easypay REST `initiate-ma-transaction` +
  `inquire-transaction` (staging host test mode mein), header
  `Credentials: Base64(username:password)`, inquiry mein
  `transactionStatus: PAID` par hi credit. Hash key hosted-checkout
  variant ki hai, is REST flow mein bheji nahi jati, lekin env mein
  lazmi rakhi hai taake aadhi-configured halat "configured" na dikhe.
  Kuch merchant accounts ko inquiry mein account number chahiye hota hai
  — woh mile to `EASYPAISA_ACCOUNT_NUM` bharna. **Easypaisa flow ko ek
  asal sandbox/live merchant test se confirm karna baqi hai** (docs ke
  kuch hisse ambiguous hain; server response codes log karta hai,
  secrets nahi). PayPal shamil nahi hai.
- **USDT deposit verify** — `POST /api/usdt/verify-deposit`
  `{txid, amount}`. Network + receiving address settings se server-side.
  BEP20: BSC public RPC (`BSC_RPC_URL` override) se receipt, USDT
  contract `0x55d398326f99059fF775485246999027B3197955` (18 decimals) ka
  Transfer log receiving address ko, amount exact cent tak (BigInt).
  TRC20: TronGrid (`TRONGRID_API_URL`, optional `TRONGRID_API_KEY`),
  contract `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` (6 decimals), confirmed +
  amount match. Success par ek hi transaction mein txid create-only
  record (`usdt_chain_txns/{network}_{txid}` — dobara use par 409, doosra
  credit nahi), approved deposit doc, balance credit, notification +
  push. Ghalat amount/address/unconfirmed par saaf refusal aur txid
  record **nahi** hota (theek karke dobara try kar sakte ho).
- **USDT deposit baghair txid** — `POST /api/usdt/verify-deposit-by-sender`
  `{amount, senderAddress}` (Wallet mein primary flow; txid wala tareeqa
  fallback hai). User apne wallet se USDT bhej kar amount + bhejne wala
  address dalta hai; server pichlay 7 din ke USDT transfers scan karta hai
  (BEP20: BSC RPC `eth_getLogs` Transfer sender→admin, chunked; TRC20:
  TronGrid TRC20 transfers), exact amount wala sab se purana **unused** tx
  wohi create-only record se credit hota hai — ek tx dono tareeqon se
  dobara credit nahi hota. Payment na mile to kuch credit/record nahi
  hota. **Binance/exchange se bheja gaya deposit is tareeqay se nahi
  milega** (sender exchange ka hot wallet hota hai) — us ke liye txid
  wala tareeqa hai.
- **USDT auto withdraw** — `POST /api/usdt/auto-withdraw`
  `{amount, address, clientRequestId?}`. Pehle sab pre-checks: hot
  wallet key env mein + settings address + dono ka match (mismatch par
  send refuse), amount >= `usdtAutoWithdrawMin`, upgrade gate
  (non-upgraded non-admin ko 403 `upgrade-first`), address format,
  user balance, hot wallet USDT + gas (BNB/TRX) — gas/USDT kam ho to
  400, kuch debit nahi hota. Phir ek transaction mein debit +
  `withdraws` doc `processing` (clientRequestId ho to deterministic id
  se dedupe — dobara call par wohi record ki state milti hai), phir
  on-chain send. Success: doc `approved` + `txHash`, "Withdrawal sent"
  notification tx hash ke saath + push. Pakki send failure par pura
  refund + doc `failed`. Agar transaction broadcast ho jaye lekin
  confirmation maloom na ho to refund **nahi** hota (double-pay ka risk)
  — 202 `send-unconfirmed` tx hash ke saath milta hai, admin check kare.
  Private key kabhi log nahi hoti. Server start par bhi best-effort
  key/address match check log hota hai.
- **FCM push:** server helper har in-app notification ke saath push bhi
  bhejta hai (best-effort — push fail ho to paisay wala kaam nahi
  rukta; invalid tokens user doc se saaf ho jate hain). Wired hai:
  poster settle approve/reject, staff review decisions, upgrade bonus,
  gateway credit, USDT deposit credit, USDT withdraw sent/failed,
  auto-approve sweep. `POST /api/push/announcement` `{title, message}`
  (sirf admin) sab `fcmToken` walay users ko push bhejta hai aur
  `{sent, failed}` deta hai; in-app announcement doc client khud likhta
  hai. Push ke liye service account + client par VAPID key
  (`settings.fcmVapidKey`) chahiye.
- **Auto-approve sweep:** server ke andar timer, env
  `AUTO_APPROVE_SWEEP_MINUTES` (default 15, 0 = off), pehli run boot ke
  ~30 second baad. Service account na ho to sweep band aur log mein
  saaf likha aata hai. (1) Pending Approval Timer
  (`settings.autoApproveHours` > 0): manual deposits (gateway kabhi
  nahi) + admin-task submissions timer se purane hon to staff-review
  walay hi money effects se approve (actor `system`). **Withdrawals
  kabhi auto-approve nahi hotay.** (2) Poster auto-approve: poster task
  ki pending submissions `task.autoApproveDays` (1–7) se purani hon to
  pura poster settlement (worker reward, referrer commission pool se ya
  poster ko wapas, task finish/refund) aur worker + poster dono ko
  notification. Safety: `createdAt` asal timestamp parse na ho to item
  skip + count log (epoch-old kabhi nahi samjha jata — purane
  client-written docs jin mein createdAt nahi hai woh auto-approve nahi
  hongay), har run mein cap 50+50, ek item fail ho to baqi chaltay
  rehte hain, summary log hoti hai.
- **Deps:** `ethers` 6.17.0 (BEP20 signing/balance — maintained,
  standard library) aur `tronweb` 6.5.2 (TRC20 — Tron ka official JS
  SDK), dono exact pinned. Baqi sab Node built-ins (`fetch`, `crypto`).

Verify kiya gaya (2026-12-09): `npm install` kamyab (ethers + tronweb
pinned), `node --check server.js` pass. Bina secrets ke boot: `GET /`
200, `/api/health` phase 3, `/api/config` sab booleans false, saaray
naye POST endpoints saaf 503 (service account pehle check hota hai),
malformed JSON 400, unknown API 404. Dummy gateway env vars ke saath
boot par `/api/config` mein dono gateways configured + test mode true
dikha (gateways ko koi call nahi ki gayi). Live Firestore par koi
write/test account nahi, koi asal gateway call nahi, koi asal USDT
send nahi. BSC/TronGrid read-only RPC sanity check is environment se
network par nahi chal saka — **on-chain parsing abhi unverified hai**,
pehle asal $1–2 test se confirm hoga (neeche checklist).

Baqi gaps (asal test se confirm hongay): Binance merchant keys asal
hon to create/query flow; Easypaisa sandbox/live merchant test
(inquiry mein accountNum chahiye ya nahi, yeh bhi); USDT deposit verify
+ auto withdraw asal chhoti amount se dono networks par (jo network
choose karo pehle wohi); FCM push asal device par; sweep asal pending
items par (timer chhota rakh kar ek controlled test).

## Deploy Guide (domain + hosting par live karna)

### 1. Domain khareedo
Koi bhi registrar (Namecheap, Cloudflare Registrar, Hostinger waghera)
se domain lo, masalan `goearnvehari.com`. Estimate **~$10–15/year**
(.com aam tor par) — yeh estimate hai, guarantee nahi. Domain tumharay
naam/account par hoga.

### 2. Hosting choose karo (ek choose karna hai)
Estimate **~$5–10/month** (estimate, guarantee nahi). Teen options:

- **VPS** (masalan Hetzner/DigitalOcean/Contabo ka chhota plan):
  sab se zyada control. Server par Node 20+ (ya Docker) install karo,
  code copy karo, `.env` banao, `npm install --omit=dev`, phir
  `npm start` ko hamesha chalane ke liye pm2 ya systemd use karo.
  Domain ka DNS A record VPS ke IP par lagao. HTTPS ke liye Caddy
  (auto-HTTPS, sab se asaan) ya Nginx + Let's Encrypt reverse proxy
  `localhost:3000` par. Dockerfile bhi tayyar hai agar Docker pasand ho.
- **Render**: GitHub repo connect karo ya Docker deploy karo.
  Start command `npm start`, env vars Render dashboard mein dalo.
  HTTPS platform khud deta hai. Custom domain Render settings mein add
  karke DNS record lagao jo Render bataye. Note: free tier so jata hai
  (sweep timer bhi ruk jata hai) — paid chhota plan behtar hai.
- **Railway**: repo/Docker deploy, env vars Railway dashboard mein,
  start command `npm start`, HTTPS platform deta hai, custom domain
  Railway settings se DNS record ke saath.

Teeno par: **start command `npm start`** hai, port platform `PORT` env
se deta hai (VPS par default 3000).

### 3. Env vars (server ki .env / platform dashboard mein — chat mein nahi)

| Variable | Value kahan se milegi | Required? | Na ho to kya hoga |
|---|---|---|---|
| `PORT` | Platform khud deta hai; VPS par 3000 | Optional | Default 3000 |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Firebase Console → Project settings → Service accounts → Generate new private key (tum khud generate karke sirf server .env mein paste karo, chat mein kabhi nahi) | **Required** (money endpoints ke liye) | App chalegi lekin settlement/gateway/USDT/push/sweep endpoints 503 dein ge |
| `BINANCE_PAY_API_KEY` + `BINANCE_PAY_API_SECRET` | merchant.binance.com → Developers → API Keys (merchant approval ke baad) | Optional (pair) | Binance Pay auto deposit off, manual deposit chalega |
| `BINANCE_PAY_TEST_MODE` | Khud choose karo true/false | Optional | Default false; true par bhi asal keys chahiye (sandbox host nahi hai) |
| `EASYPAISA_STORE_ID`, `EASYPAISA_USERNAME`, `EASYPAISA_PASSWORD`, `EASYPAISA_HASH_KEY` | Easypaisa merchant account milne par Easypay team/portal se | Optional (chaaron) | Easypaisa auto deposit off, manual deposit chalega |
| `EASYPAISA_TEST_MODE` | Sandbox credentials hon to true | Optional | Default false (live host) |
| `EASYPAISA_ACCOUNT_NUM` | Easypaisa agar merchant account number de | Optional | Inquiry bina accountNum ke jayegi |
| `USDT_HOT_WALLET_PRIVATE_KEY` | Apnay hot wallet ki private key (sirf server .env mein; matching address Admin Settings mein) | Optional | USDT auto withdraw off, manual withdrawal chalega |
| `BSC_RPC_URL` | Apna BSC RPC endpoint agar ho | Optional | Default public BSC RPC |
| `TRONGRID_API_URL` / `TRONGRID_API_KEY` | TronGrid account se key (rate limit ke liye) | Optional | Default TronGrid public |
| `AUTO_APPROVE_SWEEP_MINUTES` | Khud choose karo | Optional | Default 15; 0 = sweep off |

### 4. Firebase settings
1. **Authorized domains:** Firebase Console → Authentication →
   Settings → Authorized domains → apna domain add karo (warna login
   domain par block hoga). `localhost` pehle se hota hai.
2. **Firestore Rules** pehle se published hain — dobara publish nahi
   chahiye. Nayi collections (`usdt_chain_txns`) sirf server
   (service account) likhta hai, client ko access nahi chahiye.
3. **Admin Settings** app ke andar set karo: `pkrRate` (Easypaisa ke
   liye lazmi), USDT network + receiving address, hot wallet address +
   auto withdraw minimum, FCM VAPID key (Firebase Console → Project
   settings → Cloud Messaging → Web Push certificates se), AdSense IDs
   (neeche note dekho), fees/timers jo pehle se hain.
4. **HTTPS lazmi hai** — login, FCM push aur gateway flows HTTPS
   mangte hain. Render/Railway khud dete hain; VPS par Caddy ya
   Nginx + Let's Encrypt lagao.

### 5. Pehle login ke baad test checklist (chhoti amounts se, ek ek karke)
1. Admin account (rohan wala) se login — Admin panel, Users list aur
   Tasks load honay chahiye.
2. Ek manual deposit request + admin approve — balance barhna chahiye.
3. Ek poster task par submission approve (poster settle) — worker ko
   $0.10, commission theek jaye.
4. Gateway: jo configured ho us se ek chhota asal payment (Binance Pay
   $1 ya Easypaisa chhoti PKR amount), phir Check & credit — balance
   sirf payment ke baad barhe, dobara check par double na ho.
5. USDT deposit: receiving address par **$1–2** bhejo (choose kiye hue
   network par — BEP20 default hai, ghalat network par bheja gaya USDT
   wapas nahi aata), amount + apna sender address dal kar verify karo
   (txid ke baghair); phir wohi payment dobara claim karo to refuse/
   payment-not-found aana chahiye. Txid wala tareeqa bhi test kar lo.
6. USDT auto withdraw: hot wallet mein chhota float + gas (BNB/TRX)
   rakh kar **$1–2** apnay wallet par withdraw karo, tx hash check karo.
7. Push test: announcement bhejo ya koi approval karo — phone/browser
   par notification aani chahiye (pehle browser notification permission
   allow karna hoga).
8. Sweep test (optional): timer chhota (masalan 1 ghanta) rakh kar ek
   purani pending manual deposit dekho khud approve hoti hai ya nahi;
   withdrawal kabhi khud approve nahi hona chahiye.

### 6. Zaroori notes
- **Binance merchant keys:** Individual Merchant application ka result
  abhi unknown hai, aur Muse app mein saved keys 2026-12-04 ke live
  test mein fail hui theen — wohi keys yahan bhi kaam nahi karengi.
  Merchant approval ke baad asal API key/secret merchant portal se
  lekar sirf server .env mein dalna.
- **Easypaisa merchant credentials:** merchant account approve honay par
  Store ID/username/password/hash key milenge; pehle sandbox
  (`EASYPAISA_TEST_MODE=true` + sandbox credentials) par test, phir
  live. `pkrRate` Admin Settings mein set karna na bhoolna.
- **PayPal** is app mein shamil nahi hai (Pakistan account par receive
  nahi hota).
- **Hot wallet safety:** sirf chhota float rakho (jitna auto withdraw
  ke liye chahiye), bara balance alag wallet mein. Private key sirf
  server .env mein — chat, code ya screenshot mein kabhi nahi. Pehla
  test $1–2 se.
- **AdSense:** banner tabhi asal ads dikhayega jab AdSense account
  approved ho aur domain AdSense mein added/approved ho; IDs Admin
  Settings mein dalo. Approval se pehle slot khaali rahega, app chalegi.
- **APK baad mein:** abhi yeh web app hai (domain link se chalegi,
  phone par "Add to Home screen" bhi ho sakta hai). Asal APK chahiye
  to baad mein isi domain ko wrapper (masalan Capacitor/TWA) mein daal
  kar ban sakta hai — pehle web version live + test kar lo.
- **Costs dobara:** domain ~$10–15/year, hosting ~$5–10/month —
  estimates hain, asal price provider/plan par hai.

## Store + Cashback (2026-12-14 — dono options live)

- **In-app store:** Admin → Store → Products mein admin product lagata hai
  (name, price $, cashback %, category Mobile/Fashion/Home/Electronics/Other,
  image URL optional, stock optional — khaali = unlimited). User Store page
  se balance se buy karta hai: price foran kat ti hai, order pending rehta
  hai, cashback sirf admin approval par balance mein milta hai. Admin order
  reject kare to poori price refund + stock wapas. Dobara review par double
  credit/refund nahi hota.
- **External shops:** Admin → Store → Shops mein shop link (https) + cashback
  % lagata hai. User shop visit karke khareedari ke baad claim submit karta
  hai (order amount, order ID/text proof ya screenshot). Cashback server
  shop % se khud compute karta hai (claim amount max $10,000); admin
  approval par balance mein milta hai.
- **Data:** `store_products`, `store_shops`, `store_orders`,
  `cashback_claims` — sab server-only collections (firebase-admin),
  Firestore Rules republish nahi chahiye. Endpoints: `/api/store/catalog`,
  `/api/store/me`, `/api/store/buy`, `/api/store/claim`,
  `/api/store/admin` (+ product/shop/delete/review). Service account na ho
  to saaf 503, UI mein unavailable message.
- **Wallet:** Cashback Earnings card ab asal approved orders+claims se
  banta hai (Last 3 Months + Current Month, pending alag).
- Employee ko store management nahi milta — sirf admin.

## Poster profile box (2026-12-14)

- Task submit page par SproutGigs-style poster info box: **Done**
  (approved of workers), **Poster** naam (admin task par asal
  user ka naam, employee ke template se post kiye task par employee
  ka naam; email kabhi nahi; naam na ho to "Admin"/"Employee"),
  **Time to rate** (auto-approve days), **Category**,
  **Member since** (poster account ki umar), **Poster stats**
  (approved / approval %; koi reviewed submission na ho to "New poster").
- Data server endpoint `GET /api/poster-profile?taskId=...` se aata hai
  (ID-token verified, sirf aggregate stats — email/balance kabhi nahi).
  Service account na ho to box basic fields (Done/Time to rate/Category)
  dikha kar gracefully degrade ho jata hai. Money/submission logic
  change nahi hui.

## App English, Admin panel Roman Urdu (2026-12-17)

- User-facing app (Home, Tasks, submit page, Wallet, Team, Poster pages,
  Store user view, auth, user toasts/errors, notifications to users) ab
  English mein hai.
- Admin panel (review queues, Admin Post, Templates, Users, Settings,
  Proofs, Referral list, Admin Store, employee sections) jaan boojh kar
  Roman Urdu mein hi rakha hai — user ki correction "Admin panel nahi".
- Kuch shared poster/admin components (post-form validation, My Jobs,
  Templates list) English dikhayenge kyunke wohi code poster pages par
  bhi chalta hai; admin-only strings Roman Urdu hi hain.
- Purana data (task titles/steps, purani notifications) change nahi hua.

## Own profile page (2026-12-17)

- 3-dot menu mein **👤 Profile** — sirf apna profile page
  (SproutGigs-style), doosre users ke public profile nahi.
- Page par: naam, apni email, Member Since, badges (★ Upgraded /
  Admin / Employee), **Freelancer Performance** (Tasks Done,
  Satisfied, Not Satisfied, Pending Rating, Earned, Earned/Task,
  Freelancer Level) aur **Buyer Performance** (Jobs Started,
  Tasks Paid, Avg. Payment, Jobs Finished, Tasks Satisfied %,
  Buyer Level). Referral code profile par nahi hai — woh sirf
  Team page par rehta hai.
- **Level rules:** Level 0 starter; Level 1 ≥10, Level 2 ≥50,
  Level 3 ≥200, Level 4 ≥1000, Level 5 ≥5000 — Freelancer Level
  Satisfied tasks par, Buyer Level Tasks Paid par. Page par
  next level ka hint bhi dikhta hai.
- Data server endpoint `GET /api/my-profile` se aata hai
  (ID-token verified, uid hamesha token se — query param se nahi,
  is liye koi doosre ka profile/email/balance nahi dekh sakta).
  Money/logic change nahi hui.
- **Upgrade + Cashback status (2026-12-19):** Profile page par do
  status cards bhi hain — **Upgrade Status** (★ Upgraded ✓ /
  Not upgraded, upgrade date + fee paid agar record ho; na ho to
  "Upgrade now" button wohi purana upgrade flow chalata hai) aur
  **Cashback Status** (Cashback Earned/Pending $, approved/pending
  orders+claims count, "Open Store" button). Data wohi
  `GET /api/my-profile` endpoint deta hai (apna upgrade record +
  apne store orders/claims). Home/Wallet par Upgrade card wapas
  nahi aaya.

## Report / Hide / Block / Follow buttons (2026-12-17)

- Task submit page par poster box ke neeche SproutGigs-style row:
  **Report Job | Hide Job | Block Buyer | Follow Buyer** (Follow green
  button; states: Unhide / Unblock / Following ✓). Apni task par
  Block/Follow nahi dikhta (khud ko block/follow nahi kar sakte).
- **Report Job:** wajah likhna lazmi; report server-side
  `job_reports` mein save hoti hai, Admin panel ke naye **Reports**
  section mein dikhti hai (task, poster, report karne wala, wajah,
  date; Resolve/Delete). Employee ko Reports access nahi. Ek user ki
  ek task par ek hi open report rehti hai.
- **Hide Job / Block Buyer:** woh task / us poster ke saare tasks
  sirf us user ki Tasks list (aur Home Today's tasks, category
  counts) se chhup jate hain. Preferences server-side
  `user_task_prefs` mein per-user save hoti hain.
- **Follow Buyer:** poster naya task post kare (poster post, admin
  post, repost, ya employee template post) to followers ko in-app
  notification milta hai: "New task from <name>". Har task par sirf
  ek dafa (`followersNotifiedAt` flag).
- Saare endpoints ID-token verified hain, poster identity server
  task doc se resolve karta hai, email kahin expose nahi hota, aur
  Firestore Rules republish nahi chahiye. Money logic change nahi.

## Sign in with Google (2026-12-17)

- Login/Sign up page par email form ke neeche **Continue with Google**
  button (Google G styling, "or" divider). Firebase
  `signInWithPopup(GoogleAuthProvider)`; popup blocked/closed ho to
  `signInWithRedirect` fallback, return par `getRedirectResult`
  handle hota hai. Errors English mein saaf dikhte hain; same email
  par password account pehle se ho to message aata hai ke password
  se login karo.
- Pehle Google login par users doc email-signup jaisa banta hai
  (name Google profile se, referralCode generate, balance 0,
  admin/employee auto-grant nahi). Referral code optional field mein
  pehle likha ho (ya `?ref=` link se aaya ho) to `referredBy` set
  hota hai aur referral record banta hai — code sessionStorage mein
  popup/redirect ke paar mehfooz rehta hai. Maujooda profile kabhi
  overwrite nahi hota (balance/upgrade/admin/employee/referral).
- Firebase Auth mein Google sign-in enabled aur Railway domain
  Authorised domains mein pehle se hai. Money logic change nahi.

## Proof file name only (2026-12-17)

- Submit proofs page (aur Needs Revise resubmit, wohi form) par
  screenshot proof choose karne ke baad sirf **Choose file + file
  ka naam** dikhta hai, SproutGigs ki tarah — full screenshot
  preview nahi dikhta. Upload/compression/submit logic waisa hi
  hai; reviewer ko screenshot review queues/Proofs mein pehle ki
  tarah dikhta hai. Comment box nahi hai. Baaki image uploads
  (deposit, store claim, referral list) change nahi hue.

## Add account / Switch account (2026-12-19)

- 3-dot menu mein **Switch account** list (naam + email, current par
  ✓) aur **＋ Add account** hai. Login page par bhi saved accounts
  dikhte hain. Add account current account ko logout kiye baghair
  doosre account ka login form (email/password + Google) kholta hai.
- Har saved account ka apna named Firebase app instance hai, is liye
  har account ka Auth session device par alag mehfooz rehta hai aur
  switch par password dobara nahi mangta jab tak session valid hai.
  Password kabhi localStorage/code/logs mein save nahi hota; device
  par sirf slot + uid + naam + email rehta hai (`gev-accounts`).
- Session expire/revoke ho jaye to sirf usi account ka password
  manga jata hai (email pehle se bhara, readonly).
- **Log out** sirf current account ko logout karke switcher se
  hatata hai; doosra saved account ho to us par switch ho jata hai,
  warna login page. Auto-logout bhi yehi karta hai.
- Switch par saari per-account in-memory state clear hoti hai
  (balance/notifications/role data mix nahi hota) aur purani
  in-flight loads generation check se bail kar jati hain. Admin tab
  sirf admin ko, employee sections sirf employee ko. Money logic
  change nahi.

## Fix: Add account Sign up tap (2026-12-19)

- Auth form ka apna `authBusy` state hai — app ke kisi aur stuck
  `busy` kaam se Sign up/Login button disabled nahi rehta. Add
  account khulne, mode badalne aur cancel par busy reset hota hai.
- Submit par saaray fields (name/email/password/referral) render se
  pehle parhay jatay hain; pehle render form wipe kar deta tha aur
  name/referral khali chala jata tha. Khali field ya 6 se chhota
  password clear English error deta hai, button "Please wait…"
  dikhata hai.
