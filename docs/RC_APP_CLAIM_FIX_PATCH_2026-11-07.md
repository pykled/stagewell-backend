# App-side RevenueCat identity fix — patch file (2026-11-07)

**STATUS: NOT APPLIED.** `~/projects/stagewell/app` on `master` is untouched. An app change ships only
with a TestFlight build (1.0.19), after Checker review. This file is the complete change as a unified
diff against `app/` at `73b550a` (master, 2026-11-06), plus the test plan.

Companion: backend branch `fix/rc-claim-gap` (TRANSFER handling, alias auto-claims) — see
`FIXLOG_rc-claim-gap_2026-11-07.md` in `~/projects/stagewell/docs/`.

## What it fixes (audit 2026-11-05, H1)

1. The SDK starts anonymous (`Purchases.configure({ apiKey })`, no app user id) and the paywall buys
   under whatever identity the SDK has. If `logIn(uid)` failed or never ran, the receipt belongs to a
   `$RCAnonymousID` the server cannot map to a profile.
2. `setUserId()` discards the `logIn` result, so the passive session paths (cold start,
   `onAuthStateChange`) never record a claim even when the customer already has an active entitlement.
3. `claim_subscription` only runs inside `loginAndSyncSubscription` on explicit sign-in.

The patch makes three guarantees: **no purchase or restore under an identity that is not the
Supabase uid**, **every successful `logIn` with an active entitlement records a claim**, and
**every successful purchase/restore records a claim**. All additions are idempotent and non-fatal
to the user flow except the purchase gate itself.

## Unified diff

```diff
--- a/app/src/lib/revenuecatClient.ts
+++ b/app/src/lib/revenuecatClient.ts
@@ -216,13 +216,78 @@
  * @example
  * const result = await setUserId(user.id);
  * if (!result.ok) {
  *   // Handle failure case
  * }
  */
-export const setUserId = (userId: string): Promise<RevenueCatResult<void>> => {
-  return guardRevenueCatUsage("setUserId", async () => {
-    await Purchases.logIn(userId);
-  });
-};
+export const setUserId = (userId: string): Promise<RevenueCatResult<void>> => {
+  return guardRevenueCatUsage("setUserId", async () => {
+    const info = await logInWithRetry(userId);
+    // A customer that already has an active entitlement (e.g. bought on a pre-auth
+    // build under an anonymous id that logIn just aliased) is claimed right here, so
+    // the server can resolve its renewals. Non-fatal and idempotent.
+    if (Object.keys(info.entitlements.active || {}).length > 0) {
+      await claimSubscription(userId, info.originalAppUserId);
+    }
+  });
+};
+
+/**
+ * Purchases.logIn with one retry after 2 s (transient network errors on cold start
+ * were the most likely reason the three anonymous payers never got aliased).
+ * Returns the CustomerInfo of the logged-in customer.
+ */
+async function logInWithRetry(userId: string): Promise<CustomerInfo> {
+  try {
+    return (await Purchases.logIn(userId)).customerInfo;
+  } catch (firstError) {
+    console.warn(`${LOG_PREFIX} logIn failed for ${userId.slice(0, 8)}…, retrying once:`, firstError);
+    await new Promise((r) => setTimeout(r, 2000));
+    return (await Purchases.logIn(userId)).customerInfo;
+  }
+}
+
+/**
+ * Make sure the SDK identity IS the Supabase uid before money moves.
+ * Logs in (aliasing any anonymous id the device still holds) when it is not, and
+ * fails if the SDK still reports another id afterwards. Call before every
+ * purchasePackage / restorePurchases.
+ */
+export const ensureRevenueCatIdentity = (
+  userId: string,
+): Promise<RevenueCatResult<{ aliased: boolean }>> => {
+  return guardRevenueCatUsage("ensureRevenueCatIdentity", async () => {
+    const current = await Purchases.getAppUserID();
+    if (current === userId) return { aliased: false };
+    await logInWithRetry(userId);
+    const after = await Purchases.getAppUserID();
+    if (after !== userId) {
+      throw new Error(`identity mismatch after logIn (sdk=${after.slice(0, 12)}…)`);
+    }
+    return { aliased: true };
+  });
+};
+
+/**
+ * Record the current RC customer (its original app user id, which stays the
+ * anonymous id after an alias) for this Supabase user. Fire-and-forget safe:
+ * never throws, never blocks the UI.
+ */
+export const claimCurrentCustomer = async (userId: string): Promise<void> => {
+  if (isWeb || !isEnabled) return;
+  try {
+    const info = await Purchases.getCustomerInfo();
+    await claimSubscription(userId, info.originalAppUserId);
+  } catch (err) {
+    console.warn(`${LOG_PREFIX} claimCurrentCustomer failed (non-fatal):`, err);
+  }
+};
 
 /**
  * Log out the current user
@@ -641,12 +706,20 @@
  * @returns true if the subscription is already owned by a different account
  */
 const claimSubscription = async (supabaseUserId: string, rcAppUserId: string): Promise<boolean> => {
   try {
+    // The RPC is SECURITY DEFINER but only executable as `authenticated`. Without a
+    // session (email sign-up awaiting confirmation) it fails with 42501; skip instead
+    // of logging a misleading error. setUserId runs again on SIGNED_IN and claims then.
+    const { data: sessionData } = await supabase.auth.getSession();
+    if (!sessionData.session) {
+      console.log(`${LOG_PREFIX} claimSubscription skipped: no session yet`);
+      return false;
+    }
     const { data, error } = await supabase.rpc('claim_subscription', {
       p_supabase_user_id: supabaseUserId,
       p_rc_app_user_id: rcAppUserId,
     });
 
     if (error) {
       console.error(`${LOG_PREFIX} claimSubscription RPC error:`, error.message);
```

```diff
--- a/app/src/app/paywall.tsx
+++ b/app/src/app/paywall.tsx
@@ -17,9 +17,12 @@
 import {
   isRevenueCatEnabled,
   getOfferings,
   purchasePackage,
   restorePurchases,
   syncSubscriptionStatus,
   isUpgrade as checkIsUpgrade,
+  ensureRevenueCatIdentity,
+  claimCurrentCustomer,
 } from '@/lib/revenuecatClient';
+import { useAuthStore } from '@/lib/auth-store';
 import type { PurchasesPackage } from 'react-native-purchases';
@@ -440,10 +443,26 @@
     console.log(`[Paywall] Initiating purchase: ${currentTier} -> ${newTier}, isUpgrade: ${isUpgrading}`);
     setIsLoading(true);
+    // Never buy under an anonymous RevenueCat identity: the backend can only link a
+    // receipt whose app_user_id (or alias) is the Supabase uid.
+    if (!userId) {
+      setIsLoading(false);
+      Alert.alert('Sign in required', 'Please sign in before subscribing.');
+      return;
+    }
+    const identity = await ensureRevenueCatIdentity(userId);
+    if (!identity.ok) {
+      setIsLoading(false);
+      console.warn(`[Paywall] purchase blocked: RC identity not ready (${identity.reason})`);
+      Alert.alert('Please try again', 'We could not connect your account to the App Store. Check your connection and retry.');
+      return;
+    }
     const result = await purchasePackage(pkg);
     setIsLoading(false);
 
     if (result.ok) {
+      // Belt and braces: record the RC customer that actually purchased, so a renewal
+      // that arrives before RevenueCat's alias propagates still resolves via the claim table.
+      void claimCurrentCustomer(userId);
       const syncResult = await syncSubscriptionStatus();
@@ -503,10 +522,18 @@
     setIsRestoring(true);
+    if (userId) {
+      const identity = await ensureRevenueCatIdentity(userId);
+      if (!identity.ok) {
+        setIsRestoring(false);
+        Alert.alert('Please try again', 'We could not connect your account to the App Store. Check your connection and retry.');
+        return;
+      }
+    }
     const result = await restorePurchases();
     setIsRestoring(false);
 
     if (result.ok) {
+      if (userId) void claimCurrentCustomer(userId);
       const syncResult = await syncSubscriptionStatus();
```

Plus, inside the `PaywallScreen` component body (next to the other hooks, before `handleSubscribe`):

```diff
+  const userId = useAuthStore((s) => s.user?.id ?? null);
```

```diff
--- a/app/src/app/manage-subscription.tsx
+++ b/app/src/app/manage-subscription.tsx
@@ -24,9 +24,12 @@
   getOfferings,
   getCustomerInfo,
   purchasePackage,
   restorePurchases,
   showManageSubscriptions,
   syncSubscriptionStatus,
   isUpgrade as checkIsUpgrade,
   isDowngrade as checkIsDowngrade,
+  ensureRevenueCatIdentity,
+  claimCurrentCustomer,
 } from '@/lib/revenuecatClient';
+import { useAuthStore } from '@/lib/auth-store';
 import type { PurchasesPackage } from 'react-native-purchases';
@@ -258,8 +261,25 @@
     setProcessingPlanId(targetPlan.id);
     setIsLoading(true);
 
     console.log(
       `[ManageSub] Initiating ${isDowngrading ? 'downgrade' : 'upgrade'}: ${currentTier} -> ${targetTier}`,
     );
 
+    if (!userId) {
+      setIsLoading(false);
+      setProcessingPlanId(null);
+      setResultBanner({ type: 'error', title: 'Sign in required', message: 'Please sign in before changing your plan.' });
+      return;
+    }
+    const identity = await ensureRevenueCatIdentity(userId);
+    if (!identity.ok) {
+      setIsLoading(false);
+      setProcessingPlanId(null);
+      setResultBanner({ type: 'error', title: 'Please try again', message: 'We could not connect your account to the App Store. Check your connection and retry.' });
+      return;
+    }
     const result = await purchasePackage(pkg);
     setIsLoading(false);
     setProcessingPlanId(null);
 
     if (result.ok) {
+      void claimCurrentCustomer(userId);
       // Re-sync with RevenueCat to get confirmed state
       const syncResult = await syncSubscriptionStatus();
@@ -356,8 +376,17 @@
     setIsRestoring(true);
+    if (userId) {
+      const identity = await ensureRevenueCatIdentity(userId);
+      if (!identity.ok) {
+        setIsRestoring(false);
+        setResultBanner({ type: 'error', title: 'Please try again', message: 'We could not connect your account to the App Store. Check your connection and retry.' });
+        return;
+      }
+    }
     const result = await restorePurchases();
 
     if (result.ok) {
+      if (userId) void claimCurrentCustomer(userId);
       const syncResult = await syncSubscriptionStatus();
       setIsRestoring(false);
```

Plus, inside the `ManageSubscriptionScreen` component body:

```diff
+  const userId = useAuthStore((s) => s.user?.id ?? null);
```

```diff
--- a/app/src/lib/auth-store.ts
+++ b/app/src/lib/auth-store.ts
@@ -161,8 +161,11 @@
       if (session?.user) {
         // Sync user ID with RevenueCat
-        await setUserId(session.user.id);
+        const rc = await setUserId(session.user.id);
+        if (!rc.ok && rc.reason === 'sdk_error') {
+          console.warn('[Auth] RevenueCat logIn failed on session restore for', session.user.id.slice(0, 8), rc.error);
+        }
         console.log('[Auth] Session restored for user:', session.user.email);
@@ -196,8 +199,11 @@
         if (session?.user) {
-          await setUserId(session.user.id);
+          const rc = await setUserId(session.user.id);
+          if (!rc.ok && rc.reason === 'sdk_error') {
+            console.warn('[Auth] RevenueCat logIn failed on auth change for', session.user.id.slice(0, 8), rc.error);
+          }
```

New unit test (jest, `src/lib/__tests__/revenuecat-identity.test.ts`). `revenuecatClient.ts` configures the
SDK at import time, so `react-native-purchases`, `react-native` and `./supabase` are mocked before import
and the env key is set so `isEnabled` is true:

```diff
--- /dev/null
+++ b/app/src/lib/__tests__/revenuecat-identity.test.ts
@@ -0,0 +1,96 @@
+/**
+ * Identity gate + claim path (audit 2026-11-05 H1).
+ *   - ensureRevenueCatIdentity: no-op when the SDK already is the uid; logs in otherwise;
+ *     fails when the SDK still reports another id; retries logIn once.
+ *   - setUserId: claims the original app user id when an entitlement is active, not otherwise.
+ *   - claimCurrentCustomer never throws.
+ */
+process.env.EXPO_PUBLIC_REVENUECAT_TEST_KEY = 'test_key';
+(global as any).__DEV__ = true;
+
+const rpc = jest.fn();
+const getSession = jest.fn();
+jest.mock('../supabase', () => ({ supabase: { rpc: (...a: unknown[]) => rpc(...a), auth: { getSession: () => getSession() } } }));
+jest.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
+
+const sdk = {
+  configure: jest.fn(), setLogHandler: jest.fn(), LOG_LEVEL: { ERROR: 'ERROR' },
+  getAppUserID: jest.fn(), logIn: jest.fn(), getCustomerInfo: jest.fn(),
+};
+jest.mock('react-native-purchases', () => ({ __esModule: true, default: sdk }));
+
+import { ensureRevenueCatIdentity, setUserId, claimCurrentCustomer } from '../revenuecatClient';
+
+const UID = '11111111-2222-4333-8444-555555555555';
+const ANON = '$RCAnonymousID:abc';
+const info = (active: boolean, original = ANON) => ({ originalAppUserId: original, entitlements: { active: active ? { premium: {} } : {} } });
+
+beforeEach(() => {
+  jest.clearAllMocks();
+  getSession.mockResolvedValue({ data: { session: { user: { id: UID } } } });
+  rpc.mockResolvedValue({ data: [{ claimed_by_other: false }], error: null });
+});
+
+describe('ensureRevenueCatIdentity', () => {
+  test('already the uid → ok, no logIn', async () => {
+    sdk.getAppUserID.mockResolvedValue(UID);
+    expect(await ensureRevenueCatIdentity(UID)).toEqual({ ok: true, data: { aliased: false } });
+    expect(sdk.logIn).not.toHaveBeenCalled();
+  });
+  test('anonymous → logs in and reports aliased', async () => {
+    sdk.getAppUserID.mockResolvedValueOnce(ANON).mockResolvedValueOnce(UID);
+    sdk.logIn.mockResolvedValue({ customerInfo: info(false) });
+    expect(await ensureRevenueCatIdentity(UID)).toEqual({ ok: true, data: { aliased: true } });
+    expect(sdk.logIn).toHaveBeenCalledWith(UID);
+  });
+  test('SDK still another id after logIn → sdk_error (purchase must be blocked)', async () => {
+    sdk.getAppUserID.mockResolvedValue(ANON);
+    sdk.logIn.mockResolvedValue({ customerInfo: info(false) });
+    const r = await ensureRevenueCatIdentity(UID);
+    expect(r.ok).toBe(false);
+    expect(r.ok === false && r.reason).toBe('sdk_error');
+  });
+  test('logIn retries once', async () => {
+    jest.useFakeTimers();
+    sdk.getAppUserID.mockResolvedValueOnce(ANON).mockResolvedValueOnce(UID);
+    sdk.logIn.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ customerInfo: info(false) });
+    const p = ensureRevenueCatIdentity(UID);
+    await jest.advanceTimersByTimeAsync(2000);
+    expect(await p).toEqual({ ok: true, data: { aliased: true } });
+    expect(sdk.logIn).toHaveBeenCalledTimes(2);
+    jest.useRealTimers();
+  });
+});
+
+describe('setUserId', () => {
+  test('active entitlement → claim_subscription(uid, originalAppUserId)', async () => {
+    sdk.logIn.mockResolvedValue({ customerInfo: info(true) });
+    expect((await setUserId(UID)).ok).toBe(true);
+    expect(rpc).toHaveBeenCalledWith('claim_subscription', { p_supabase_user_id: UID, p_rc_app_user_id: ANON });
+  });
+  test('no entitlement → no claim', async () => {
+    sdk.logIn.mockResolvedValue({ customerInfo: info(false) });
+    await setUserId(UID);
+    expect(rpc).not.toHaveBeenCalled();
+  });
+  test('no session yet → claim skipped, no RPC', async () => {
+    getSession.mockResolvedValue({ data: { session: null } });
+    sdk.logIn.mockResolvedValue({ customerInfo: info(true) });
+    await setUserId(UID);
+    expect(rpc).not.toHaveBeenCalled();
+  });
+});
+
+describe('claimCurrentCustomer', () => {
+  test('records the current original id and never throws', async () => {
+    sdk.getCustomerInfo.mockResolvedValue(info(true));
+    await expect(claimCurrentCustomer(UID)).resolves.toBeUndefined();
+    expect(rpc).toHaveBeenCalledWith('claim_subscription', { p_supabase_user_id: UID, p_rc_app_user_id: ANON });
+    sdk.getCustomerInfo.mockRejectedValue(new Error('offline'));
+    await expect(claimCurrentCustomer(UID)).resolves.toBeUndefined();
+  });
+});
```

Notes for the Maker who applies this:
- `CustomerInfo` is already imported as a type in `revenuecatClient.ts` (used by `getCustomerInfo`). `isWeb` / `isEnabled` / `supabase` are module-level there.
- `loginAndSyncSubscription` (explicit sign-in path) is unchanged: it already awaits `logIn` and claims when active. It still does NOT claim when inactive; `setUserId` on the following `SIGNED_IN` auth event now covers a customer that becomes active later.
- Line numbers are from `73b550a`; apply hunks by context, not by number.

## Why this is enough for the three anonymous payers

When any of them signs in on the device that still holds the anonymous RC identity:
`setUserId(uid)` → `logIn(uid)` aliases `$RCAnonymousID:…` to the uid (RC merges because the anonymous
customer has purchases and the uid is new to RC) → `entitlements.active` is non-empty →
`claim_subscription(uid, originalAppUserId = $RCAnonymousID:…)` writes the claim. The next RENEWAL
resolves on the backend either through the UUID alias or through the claim. If they instead sign in
to an account RC has already seen, RC transfers the receipt and sends `TRANSFER`, which the backend
branch records as a claim only (r2, Option A: a TRANSFER never changes a plan; the destination's plan
is set by the next INITIAL_PURCHASE/RENEWAL RC sends for it, and by the app's own RC sync meanwhile).
Payers who never open the app again stay unlinked; that is the backfill's job
(`scripts/rc-claim-backfill.mjs`, dry-run only, needs a confirmed identity per payer).

## Test plan (TestFlight build, RevenueCat SANDBOX, `REVENUECAT_PROCESS_SANDBOX=true` on a staging backend or read `webhook_events` only)

Static first: `cd app && npx tsc --noEmit && npx expo lint && npx jest` must pass.

| # | Scenario | Steps | Expected |
|---|----------|-------|----------|
| 1 | Normal sign-up then buy | Fresh install → sign up → confirm email → open paywall → buy Professional | `Purchases.getAppUserID()` logged as uid before purchase; RC customer id = uid; `webhook_events` row for INITIAL_PURCHASE has `user_id` = uid; `subscription_claims` has a row for the device's original anonymous id → uid (from `claimCurrentCustomer`) |
| 2 | Anonymous payer signs in (the H1 case) | Fresh install → do NOT sign in → use a sandbox tester to buy via a debug entry point or an older build → then sign up/sign in | After sign-in, `[RevenueCat] claimSubscription result: claimedByOther=false` in logs; `subscription_claims` row `$RCAnonymousID:… → uid`; RC dashboard shows the uid aliased to the anonymous customer |
| 3 | Purchase blocked when identity is wrong | Sign in; kill network right after sign-in so `logIn` fails twice (or force `ensureRevenueCatIdentity` to reject in a debug build) → tap Subscribe | "Please try again" alert, no `purchasePackage` call in logs, no RC transaction |
| 4 | Signed-out paywall | If the paywall is reachable signed out, tap Subscribe | "Sign in required" alert, no purchase |
| 5 | Restore on a second account (TRANSFER) | Device A: account A buys. Device B (or sign out → sign in as account B on A): Restore Purchases | RC sends `TRANSFER`; backend `webhook_events` row with `user_id` = B and, because A is a signed-in user, `error = claim_conflict` (A's anonymous ids are not claimed for B) or `transfer_noop` for a pure UUID→UUID move. **Neither profile's plan changes**: A keeps its stored state until RC's next event for it, B's plan arrives with RC's next RENEWAL for the receipt (the app's RC sync shows the entitlement to B immediately). No `clamp_*`/`grant_*` ledger rows from this event |
| 6 | Cold-start passive session with active entitlement | Account from #1, force-quit, relaunch | `setUserId` logs no error; a second `claim_subscription` call is a no-op (`claimed_by_other=false`), no duplicate claim rows |
| 7 | Email sign-up awaiting confirmation | Sign up with email, do not confirm, open the app | Log `claimSubscription skipped: no session yet`; no 42501 error; after confirming, SIGNED_IN path claims |
| 8 | Regression: manage-subscription upgrade/downgrade | From #1, upgrade to Scale, then schedule a downgrade | Identity gate passes silently (`aliased: false`), flows unchanged, PRODUCT_CHANGE webhook resolves to uid |

Ship gate: all 8 pass in sandbox, backend branch deployed first (so #5 is observable), Checker sign-off, then TestFlight → App Store review as 1.0.19.
