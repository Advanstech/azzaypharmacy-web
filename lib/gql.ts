/**
 * Azzay Pharmacy NEXUS — GraphQL Client
 * Authenticated requests using custom JWT
 */

import { getKV, saveKV } from './offline';
import { shouldQueueOfflineMutation } from './offline-ops';
import { getConnectivity } from './connectivity';

const DEFAULT_REMOTE_API = 'https://azzaypharmacy-api-production.up.railway.app/graphql';
const DEFAULT_LOCAL_API = 'http://localhost:4000/graphql';
const RAW_API = process.env.NEXT_PUBLIC_API_URL || DEFAULT_REMOTE_API;
const API = RAW_API;
const API_DIAGNOSTIC_TIMEOUT_MS = 3_000;

interface GqlOptions {
  timeout?: number;
  retryWithoutClientRef?: boolean;
  attempts?: number;
  extraHeaders?: Record<string, string>;
}

function buildApiCandidates(apiUrl: string): string[] {
  const candidates: string[] = [];
  // Always prefer localhost first (Safari treats 127.0.0.1 as a different origin)
  if (apiUrl.includes('://127.0.0.1:')) {
    candidates.push(apiUrl.replace('://127.0.0.1:', '://localhost:'));
  }
  candidates.push(apiUrl);
  if (apiUrl.includes('://localhost:')) {
    candidates.push(apiUrl.replace('://localhost:', '://127.0.0.1:'));
  }
  return [...new Set(candidates)];
}

function buildApiCandidateSet(primaryApi: string): string[] {
  const primaryCandidates = buildApiCandidates(primaryApi);
  const fallbackCandidates = new Set<string>(primaryCandidates);

  const localApi = DEFAULT_LOCAL_API;
  const remoteApi = DEFAULT_REMOTE_API;

  if (primaryApi !== localApi) {
    for (const candidate of buildApiCandidates(localApi)) fallbackCandidates.add(candidate);
  }
  if (primaryApi !== remoteApi) {
    for (const candidate of buildApiCandidates(remoteApi)) fallbackCandidates.add(candidate);
  }

  return [...fallbackCandidates];
}

function getApiRootUrl(apiUrl: string): string | null {
  try {
    const url = new URL(apiUrl);
    url.pathname = '/';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

async function diagnoseApiReachability(apiUrl: string): Promise<string> {
  const rootUrl = getApiRootUrl(apiUrl);
  if (!rootUrl) return 'invalid API URL';

  try {
    const res = await fetch(rootUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(API_DIAGNOSTIC_TIMEOUT_MS),
    });
    return `API root reachable (${res.status}) but GraphQL request failed`;
  } catch {
    return `API root unreachable (${rootUrl})`;
  }
}

const API_CANDIDATES = buildApiCandidateSet(API);
let currentActiveApi: string = API_CANDIDATES[0] || API;

export function getCurrentApiUrl(): string {
  return currentActiveApi || API;
}

// Token can be set externally by the StoreProvider once auth is ready
let _token: string | null = null;

export function getAuthToken(): string | null {
  return _token;
}

export function getAuthUserId(token = _token): string | null {
  const encodedPayload = token?.split('.')[1];
  if (!encodedPayload) return null;

  try {
    const base64 = encodedPayload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - base64.length % 4) % 4), '=');
    const payload = JSON.parse(atob(padded));
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

function syncNativeAuth() {
  if (typeof window === 'undefined' || (!('__TAURI__' in window) && !('__TAURI_INTERNALS__' in window))) return;

  const apiForNative = currentActiveApi || API;
  import('./tauri-native')
    .then(m => m.nativeSetSyncAuth(apiForNative, _token, getAuthUserId()))
    .catch(() => {});
}

export function setAuthToken(token: string | null) {
  _token = token;
  if (token) {
    console.log('[gql] Auth token set');
  } else {
    console.log('[gql] Auth token cleared');
  }
  // Feed the native sync daemon (Tauri only — no-op in browser)
  syncNativeAuth();
}

function resolveAuthToken(): string | null {
  return _token;
}

// ── In-flight query dedup ────────────────────────────────────────────────────
// The store's refetchAll, dashboard layout effects, and page-level effects can
// all fire the same read query within the same tick (e.g. on login or branch
// switch). Sharing the in-flight promise collapses those into ONE HTTP request
// instead of 2-3 identical ones — critical on slow connections where the
// doubled multi-MB payloads were saturating the link.
// Mutations are NEVER deduped: two identical mutations are intentional.
const inflightQueries = new Map<string, Promise<unknown>>();

function hashCacheScope(value: string): string {
  let first = 2166136261;
  let second = 2246822519;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 3266489917);
  }
  return `${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}

function getAuthCacheScope(token: string): string {
  const payload = token.split('.')[1];
  if (payload && typeof atob === 'function') {
    try {
      const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
      const claims: unknown = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')));
      if (claims && typeof claims === 'object' && 'sub' in claims && typeof claims.sub === 'string' && claims.sub) {
        return claims.sub;
      }
    } catch {
      // Non-JWT or non-ASCII tokens fall back to a token-specific cache scope.
    }
  }
  return token;
}

function getQueryCacheKey(query: string, variables: Record<string, unknown> | undefined): string | null {
  const token = resolveAuthToken();
  if (!token) return null;
  // Keep the branch and filter variables in the key so offline branch switches
  // read the last snapshot for that exact query rather than another branch's data.
  return `gql-query:v1:${hashCacheScope(getAuthCacheScope(token))}:${query.trim()}:${JSON.stringify(variables ?? {})}`;
}

async function executeQueryWithOfflineCache<T>(
  query: string,
  variables?: Record<string, unknown>,
  options?: GqlOptions
): Promise<T> {
  const cacheKey = getQueryCacheKey(query, variables);
  if (cacheKey && getConnectivity() === 'OFFLINE') {
    const cached = await getKV(cacheKey);
    if (cached !== undefined) return cached as T;
  }

  try {
    const data = await executeGql<T>(query, variables, options);
    if (cacheKey) await saveKV(cacheKey, data);
    return data;
  } catch (error) {
    if (cacheKey && shouldQueueOfflineMutation(error)) {
      const cached = await getKV(cacheKey);
      if (cached !== undefined) return cached as T;
    }
    throw error;
  }
}

export function gql<T = unknown>(
  query: string,
  variables?: Record<string, unknown>,
  options?: GqlOptions
): Promise<T> {
  if (!/^\s*query\b/.test(query)) {
    return executeGql<T>(query, variables, options);
  }
  const key = `${resolveAuthToken() ?? ''}|${query}|${JSON.stringify(variables ?? {})}`;
  const existing = inflightQueries.get(key);
  if (existing) return existing as Promise<T>;
  const p = executeQueryWithOfflineCache<T>(query, variables, options).finally(() => {
    if (inflightQueries.get(key) === p) inflightQueries.delete(key);
  });
  inflightQueries.set(key, p);
  return p;
}

// Older API builds don't know the clientRef idempotency field — when the
// server rejects it with a validation error, strip it and retry once so the
// app keeps working against both old and new schemas.
function isClientRefUnsupported(text: string): boolean {
  // Raw error bodies carry JSON-escaped quotes (\"clientRef\") — strip
  // backslashes first so both plain text and JSON-encoded messages match.
  const t = text.replace(/\\/g, '');
  return /Cannot query field "clientRef"|Unknown argument "clientRef"/.test(t);
}

function stripClientRef(
  query: string,
  variables?: Record<string, unknown>
): { query: string; variables?: Record<string, unknown> } {
  const q = query
    .replace(/,\s*\$clientRef\s*:\s*String!?/g, '')
    .replace(/\$clientRef\s*:\s*String!?\s*,\s*/g, '')
    .replace(/,\s*clientRef\s*:\s*\$clientRef/g, '')
    .replace(/clientRef\s*:\s*\$clientRef\s*,?\s*/g, '')
    .replace(/\bclientRef\b(?!\s*:)/g, '');
  const v = variables ? { ...variables } : undefined;
  if (v) delete v.clientRef;
  return { query: q, variables: v };
}

async function executeGql<T = unknown>(
  query: string,
  variables?: Record<string, unknown>,
  options?: GqlOptions
): Promise<T> {
  const queryName = query.match(/(query|mutation) (\w+)/)?.[2] || 'Unknown';
  const token = resolveAuthToken();

  console.log(`[gql] [${queryName}] Requesting...`, {
    authenticated: Boolean(token),
    apiUrl: API,
    apiCandidates: API_CANDIDATES,
  });

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(await getOfflineLeaseHeaders(variables)),
      ...options?.extraHeaders,
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let res: Response | null = null;
    let usedApi = currentActiveApi;

    // Single request to active candidate with sequential fallback on network failure
    const candidatesToTry = [
      currentActiveApi,
      ...API_CANDIDATES.filter((c) => c !== currentActiveApi),
    ];

    for (const candidate of candidatesToTry) {
      // Retry each candidate up to 2 times — handles brief API restarts
      // and transient network blips without flooding the console with errors.
      const maxAttempts = options?.attempts ?? 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const response = await fetch(candidate, {
            method: 'POST',
            headers,
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(options?.timeout ?? 90_000),
          });
          res = response;
          usedApi = candidate;
          currentActiveApi = candidate; // Stick with working endpoint
          syncNativeAuth();
          break;
        } catch (err: any) {
          const isLastAttempt = attempt === maxAttempts;
          if (isLastAttempt) {
            console.warn(`[gql] [${queryName}] Attempt on ${candidate} failed: ${err?.message || err}`);
          } else {
            await new Promise(r => setTimeout(r, 500));
          }
        }
      }
      if (res) break;
    }

    if (!res) {
      const diagnostics = await Promise.all(API_CANDIDATES.map(diagnoseApiReachability));
      const diagnosticMessage = diagnostics.join(' | ');
      throw new Error(
        `NetworkError when attempting to fetch resource. ${diagnosticMessage}`
      );
    }

    if (res.status === 401) {
      console.error(`[gql] [${queryName}] Unauthorized! Status: 401 (${usedApi}) — checking localStorage for fresh token`);
      _token = null;
      // Try reading a fresh token from localStorage (custom JWT stored by custom-auth.tsx)
      try {
        const storedToken = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null;
        if (storedToken && storedToken !== token) {
          _token = storedToken;
          const retryHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${storedToken}`,
            ...(await getOfflineLeaseHeaders(variables)),
            ...options?.extraHeaders,
          };
          const retryRes = await fetch(usedApi, {
            method: 'POST',
            headers: retryHeaders,
            body: JSON.stringify({ query, variables }),
          });
          if (retryRes.ok) {
            const retryJson = await retryRes.json();
            if (retryJson.errors?.length) throw new Error(retryJson.errors[0].message);
            console.log(`[gql] [${queryName}] Retry with stored token succeeded`);
            return retryJson.data as T;
          }

        }
      } catch (retryErr) {
        console.warn(`[gql] [${queryName}] Token retry failed:`, retryErr);
      }
    }

    async function getOfflineLeaseHeaders(variables?: Record<string, unknown>): Promise<Record<string, string>> {
      const branchIds = [...new Set([
        variables?.branchId,
        variables?.sourceBranchId,
        variables?.destBranchId,
      ].filter((value): value is string => typeof value === 'string' && value.length > 0))];
      if (!branchIds.length) return {};
      const leases: Record<string, string> = {};
      let deviceId: string | undefined;
      for (const branchId of branchIds) {
        const lease = await getKV(`branch_offline_lease:${branchId}`) as
          | { deviceId?: string; token?: string; expiresAt?: string }
          | undefined;
        if (!lease?.deviceId || !lease.token || !lease.expiresAt || new Date(lease.expiresAt).getTime() <= Date.now()) continue;
        if (deviceId && deviceId !== lease.deviceId) continue;
        deviceId = lease.deviceId;
        leases[branchId] = lease.token;
      }
      if (!deviceId || !Object.keys(leases).length) return {};
      return {
        'X-Offline-Device-ID': deviceId,
        'X-Offline-Branch-Leases': JSON.stringify(leases),
      };
    }

    if (!res.ok) {
      const text = await res.text();
      if (options?.retryWithoutClientRef !== false && isClientRefUnsupported(text)) {
        console.warn(`[gql] [${queryName}] API lacks clientRef — retrying without it`);
        const s = stripClientRef(query, variables);
        return executeGql<T>(s.query, s.variables, options);
      }
      console.error(`[gql] [${queryName}] HTTP Error: ${res.status} (${usedApi})`, text);
      throw new Error(`HTTP Error ${res.status}: ${text}`);
    }

    const json = await res.json();
    if (json.errors?.length) {
      const errText = json.errors.map((e: any) => e.message).join(' ');
      if (options?.retryWithoutClientRef !== false && isClientRefUnsupported(errText)) {
        console.warn(`[gql] [${queryName}] API lacks clientRef — retrying without it`);
        const s = stripClientRef(query, variables);
        return executeGql<T>(s.query, s.variables, options);
      }
      console.error(`[gql] [${queryName}] GraphQL Errors:`, json.errors);
      throw new Error(json.errors[0].message);
    }
    return json.data as T;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[gql] [${queryName}] FETCH FAILED:`, message);
    throw err;
  }
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export const Q_PRODUCTS = `
  query GetProducts($branchId: String) {
    products(branchId: $branchId) {
      id name genericName brand category sellingPrice costPrice branchId
      stockQuantity supplierId imageUrl strength dosageForm requiresRx isControlled
      barcode nafdacNo manufacturer isActive
      updatedAt
      supplier { id name }
      stockItems { id branchId batchNo expiryDate quantity costPrice receivedAt isExpired }
    }
  }
`;

// Lightweight version for POS — omits stockItems rows (heavy payload).
// POS only needs the computed stockQuantity, not individual batch details.
export const Q_PRODUCTS_POS = `
  query GetProducts($branchId: String) {
    products(branchId: $branchId) {
      id name genericName brand category sellingPrice costPrice branchId
      stockQuantity supplierId imageUrl strength dosageForm requiresRx isControlled
      barcode nafdacNo manufacturer isActive
      updatedAt
      supplier { id name }
    }
  }
`;

export const Q_PRODUCTS_BY_SUPPLIER = `
  query GetProductsBySupplier($supplierId: String!, $branchId: String) {
    productsBySupplier(supplierId: $supplierId, branchId: $branchId) {
      id name genericName brand category sellingPrice costPrice
      stockQuantity supplierId imageUrl strength dosageForm requiresRx isControlled
      stockItems { id batchNo expiryDate quantity costPrice receivedAt isExpired }
    }
  }
`;

export const Q_SUPPLIERS = `
  query GetSuppliers($branchId: String) {
    suppliers(branchId: $branchId) {
      id name contact phone email address tin aiScore categories
      paymentTerms onTimeRate performanceScore lastOrderDate status riskLevel
      branches { id name }
    }
  }
`;

export const Q_SALES = `
  query GetSales($status: String) {
    sales(status: $status) {
      id clientRef totalAmount amountPaid change paymentMethod cashAmount momoAmount
      customerName customerPhone receiptNo subtotal discountAmt discountReason
      nhil getfund covid19Levy vat nhisClaimNo status profitMargin averageItemValue
      customerType notes isRefunded refundReason refundedAt createdAt cashierId branchId
      user { id name role }
      items {
        id quantity unitPrice total batchNo
        product { id name category }
      }
    }
  }
`;

// Paginated query for scalability (optional - falls back to full fetch if not supported by API)
export const Q_SALES_PAGINATED = `
  query GetSalesPaginated($offset: Int, $limit: Int, $branchId: String, $dateFrom: String, $dateTo: String, $status: String) {
    sales(offset: $offset, limit: $limit, branchId: $branchId, dateFrom: $dateFrom, dateTo: $dateTo, status: $status) {
      id clientRef totalAmount amountPaid change paymentMethod cashAmount momoAmount
      customerName customerPhone receiptNo subtotal discountAmt discountReason
      nhil getfund covid19Levy vat nhisClaimNo status profitMargin averageItemValue
      customerType notes isRefunded refundReason refundedAt createdAt cashierId branchId
      user { id name role }
      items {
        id quantity unitPrice total batchNo
        product { id name category }
      }
    }
  }
`;

export const Q_SALES_PAGINATED_LEGACY = `
  query GetSalesPaginatedLegacy($offset: Int, $limit: Int, $branchId: String, $dateFrom: String, $dateTo: String, $status: String) {
    sales(offset: $offset, limit: $limit, branchId: $branchId, dateFrom: $dateFrom, dateTo: $dateTo, status: $status) {
      id clientRef totalAmount amountPaid change paymentMethod
      customerName customerPhone receiptNo subtotal discountAmt discountReason
      nhil getfund covid19Levy vat nhisClaimNo status profitMargin averageItemValue
      customerType notes isRefunded refundReason refundedAt createdAt cashierId branchId
      user { id name role }
      items {
        id quantity unitPrice total batchNo
        product { id name category }
      }
    }
  }
`;

export const M_LOGIN_WITH_PIN = `
  mutation LoginWithPin($email: String!, $pin: String!) {
    loginWithPin(email: $email, pin: $pin)
  }
`;

export const M_SET_STAFF_PIN = `
  mutation SetStaffPin($userId: String!, $pin: String!, $forceChange: Boolean) {
    setStaffPin(userId: $userId, pin: $pin, forceChange: $forceChange)
  }
`;

export const Q_LOGIN_STAFF = `
  query GetLoginStaff {
    loginStaff {
      id name email role avatarUrl position phone
      branch { id name location phone }
    }
  }
`;

export const M_CREATE_STAFF_ACCOUNT = `
  mutation CreateStaffAccount($email: String!, $password: String!, $name: String!, $role: UserRole!, $branchId: String!, $position: String) {
    createStaffAccount(email: $email, password: $password, name: $name, role: $role, branchId: $branchId, position: $position)
  }
`;

export const M_SETUP_STAFF_PASSWORD = `
  mutation SetupStaffPassword($email: String!, $password: String!, $token: String!) {
    setupStaffPassword(email: $email, password: $password, token: $token)
  }
`;

export const M_GENERATE_STAFF_PASSWORDS = `
  mutation GenerateStaffPasswords {
    generateStaffPasswords
  }
`;

export const M_DELETE_STAFF = `
  mutation DeleteStaff($userId: ID!) {
    deleteStaff(userId: $userId)
  }
`;

export const M_CHANGE_PASSWORD = `
  mutation ChangePassword($currentPassword: String!, $newPassword: String!) {
    changePassword(currentPassword: $currentPassword, newPassword: $newPassword)
  }
`;

export const M_FORGOT_PASSWORD = `
  mutation ForgotPassword($email: String!) {
    forgotPassword(email: $email)
  }
`;

export const M_RESET_PASSWORD = `
  mutation ResetPassword($token: String!, $email: String!, $newPassword: String!) {
    resetPassword(token: $token, email: $email, newPassword: $newPassword)
  }
`;

export const Q_STAFF = `
  query GetStaff {
    staff {
      id supabaseId email name avatarUrl role
      branchId isOnDuty lastSeen position isActive phone
      branch { id name location phone }
    }
  }
`;

export const Q_STAFF_ACTIVITIES = `
  query GetStaffActivities($userId: ID!, $startDate: String, $endDate: String, $page: Int, $limit: Int) {
    staffActivities(userId: $userId, startDate: $startDate, endDate: $endDate, page: $page, limit: $limit) {
      items {
        id type description timestamp amount details source
      }
      totalCount
      totalPages
      currentPage
    }
  }
`;

export const Q_ME = `
  query Me {
    me {
      id supabaseId email name avatarUrl role
      branchId isOnDuty lastSeen position isActive phone
      branch { id name location phone }
    }
  }
`;

export const Q_CUSTOMERS = `
  query GetCustomers {
    customers {
      id name email phone address loyaltyPoints totalSpent createdAt
    }
  }
`;

export const Q_DASHBOARD_STATS = `
  query GetDashboardStats($branchId: String, $dateFrom: String, $dateTo: String) {
    dashboardStats(branchId: $branchId, dateFrom: $dateFrom, dateTo: $dateTo) {
      todayRevenue
      todayTransactions
      weekRevenue
      weekTransactions
      rangeRevenue
      rangeTransactions
      rangeTimeSeries { label revenue sales }
      outOfStock
      lowStock
      totalProducts
      staffOnDuty
      totalStaff
      revenueTrajectory { day amount }
      paymentMix { label pct amount }
      topProducts { name revenue qty }
      staffSales { name revenue count }
    }
  }
`;

export const Q_SALES_SUMMARY = `
  query GetSalesSummary($branchId: String, $dateFrom: String, $dateTo: String) {
    salesSummary(branchId: $branchId, dateFrom: $dateFrom, dateTo: $dateTo) {
      totalRevenue
      totalTransactions
      averageTransaction
      totalProfit
      paymentBreakdown { label pct amount }
      timeSeries { label revenue sales }
    }
  }
`;

// ─── Mutations ────────────────────────────────────────────────────────────────

export const M_CREATE_SALE = `
  mutation CreateSale(
    $userId: String!
    $branchId: String!
    $items: [SaleItemInput!]!
    $paymentMethod: PaymentMethod!
    $amountPaid: Float!
    $cashAmount: Float
    $momoAmount: Float
    $customerId: String
    $customerName: String
    $customerPhone: String
    $customerEmail: String
    $clientRef: String
    $soldAt: String
  ) {
    createSale(
      userId: $userId
      branchId: $branchId
      items: $items
      paymentMethod: $paymentMethod
      amountPaid: $amountPaid
      cashAmount: $cashAmount
      momoAmount: $momoAmount
      customerId: $customerId
      customerName: $customerName
      customerPhone: $customerPhone
      customerEmail: $customerEmail
      clientRef: $clientRef
      soldAt: $soldAt
    ) {
      id clientRef totalAmount amountPaid change paymentMethod cashAmount momoAmount
      customerName customerPhone receiptNo subtotal discountAmt discountReason
      nhil getfund covid19Levy vat nhisClaimNo status profitMargin averageItemValue
      customerType notes isRefunded refundReason refundedAt createdAt cashierId
      user { id name role }
      items {
        id quantity unitPrice total batchNo
        product { id name category }
      }
    }
  }
`;

export const M_CLOSE_TERMINAL = `
  mutation CloseTerminal($userId: String!, $physicalCash: Float, $digitalPayments: Float, $notes: String) {
    closeTerminal(userId: $userId, physicalCash: $physicalCash, digitalPayments: $digitalPayments, notes: $notes) {
      id status notes cashierName branchName totalSales cashSales momoSales
      cardSales nhisSales creditSales transactionCount closingTime
    }
  }
`;

export const M_CREATE_PENDING_SALE = `
  mutation CreatePendingSale(
    $userId: String!
    $branchId: String!
    $items: [SaleItemInput!]!
    $customerId: String
    $customerName: String
    $customerPhone: String
    $customerEmail: String
    $clientRef: String
  ) {
    createPendingSale(
      userId: $userId
      branchId: $branchId
      items: $items
      customerId: $customerId
      customerName: $customerName
      customerPhone: $customerPhone
      customerEmail: $customerEmail
      clientRef: $clientRef
    ) {
      id totalAmount amountPaid change paymentMethod receiptNo status customerName customerPhone
      createdAt
      user { id name role }
      items {
        id quantity unitPrice total batchNo
        product { id name category }
      }
    }
  }
`;

export const M_COMPLETE_PENDING_SALE = `
  mutation CompletePendingSale(
    $saleId: String!
    $userId: String!
    $paymentMethod: PaymentMethod!
    $amountPaid: Float!
    $cashAmount: Float
    $momoAmount: Float
  ) {
    completePendingSale(
      saleId: $saleId
      userId: $userId
      paymentMethod: $paymentMethod
      amountPaid: $amountPaid
      cashAmount: $cashAmount
      momoAmount: $momoAmount
    ) {
      id totalAmount amountPaid change paymentMethod cashAmount momoAmount receiptNo status customerName customerPhone
      notes createdAt
      user { id name role }
      items {
        id quantity unitPrice total batchNo
        product { id name category }
      }
    }
  }
`;

export const M_CANCEL_PENDING_SALE = `
  mutation CancelPendingSale($saleId: ID!) {
    cancelPendingSale(saleId: $saleId)
  }
`;

export const M_REQUEST_EXPENSE = `
  mutation RequestExpense($branchId: String!, $categoryId: String!, $amount: Float!, $description: String!, $date: String!, $clientRef: String, $receiptUrl: String, $invoiceUrl: String, $paymentReceiptUrl: String) {
    requestExpense(branchId: $branchId, categoryId: $categoryId, amount: $amount, description: $description, date: $date, clientRef: $clientRef, receiptUrl: $receiptUrl, invoiceUrl: $invoiceUrl, paymentReceiptUrl: $paymentReceiptUrl) {
      id amount description date status
      receiptUrl invoiceUrl paymentReceiptUrl
      category { id name }
      createdAt
    }
  }
`;

export const Q_AUTHORIZATIONS_SHIFT = `
  query GetShiftReconciliations {
    shiftReconciliations {
      id totalRevenue physicalCash digitalPayments discrepancy notes status createdAt
      pharmacist { id name }
      branch { id name }
      approvedBy { id name }
    }
  }
`;

export const Q_MY_SHIFT_RECONCILIATIONS = `
  query GetMyShiftReconciliations($userId: String!, $branchId: String) {
    myShiftReconciliations(userId: $userId, branchId: $branchId) {
      id totalRevenue physicalCash digitalPayments discrepancy notes status createdAt
      branch { id name }
      approvedBy { id name }
    }
  }
`;

export const Q_ALL_SHIFT_RECONCILIATIONS = `
  query GetAllShiftReconciliations($branchId: String) {
    allShiftReconciliations(branchId: $branchId) {
      id totalRevenue physicalCash digitalPayments discrepancy notes status createdAt
      branch { id name }
      pharmacist { id name }
      approvedBy { id name }
    }
  }
`;

export const Q_SHIFT_RECONCILIATION_BY_ID = `
  query GetShiftReconciliationById($id: String!) {
    shiftReconciliation(id: $id) {
      id totalRevenue physicalCash digitalPayments discrepancy notes status createdAt updatedAt
      branch { id name }
      pharmacist { id name email }
      approvedBy { id name email }
    }
  }
`;

export const Q_AUTHORIZATIONS_EXPENSE = `
  query GetExpensesPaginated($page: Float, $limit: Float, $branchId: String) {
    expenses(page: $page, limit: $limit, branchId: $branchId) {
      items {
        id amount description date status createdAt receiptUrl invoiceUrl paymentReceiptUrl
        branchId
        category { id name }
        requestedBy { id name }
        approvedBy { id name }
      }
      totalCount
      totalPages
      currentPage
    }
  }
`;

export const M_APPROVE_SHIFT = `
  mutation ApproveShiftReconciliation($id: String!, $physicalCash: Float, $digitalPayments: Float, $notes: String) {
    approveShiftReconciliation(id: $id, physicalCash: $physicalCash, digitalPayments: $digitalPayments, notes: $notes) {
      id status physicalCash digitalPayments discrepancy notes
    }
  }
`;

export const M_REJECT_SHIFT = `
  mutation RejectShiftReconciliation($id: String!) {
    rejectShiftReconciliation(id: $id) {
      id status
    }
  }
`;

export const M_UPDATE_EXPENSE_STATUS = `
  mutation UpdateExpenseStatus($id: ID!, $status: AuthorizationStatus!) {
    updateExpenseStatus(id: $id, status: $status) {
      id status
      approvedBy { id name }
    }
  }
`;

export const M_REJECT_EXPENSE = `
  mutation RejectExpense($id: String!) {
    rejectExpense(id: $id) {
      id status
    }
  }
`;

export const M_CREATE_EXPENSE = `
  mutation CreateExpense($branchId: String!, $categoryId: String!, $amount: Float!, $description: String!, $date: String!, $clientRef: String, $receiptUrl: String, $invoiceUrl: String, $paymentReceiptUrl: String) {
    createExpense(branchId: $branchId, categoryId: $categoryId, amount: $amount, description: $description, date: $date, clientRef: $clientRef, receiptUrl: $receiptUrl, invoiceUrl: $invoiceUrl, paymentReceiptUrl: $paymentReceiptUrl) {
      id amount description date status
      receiptUrl invoiceUrl paymentReceiptUrl
      category { id name }
      createdAt
    }
  }
`;

export const Q_EXPENSE_CATEGORIES = `
  query GetExpenseCategories {
    expenseCategories {
      id name
    }
  }
`;

export const M_GENERATE_TEMP_PASSWORD = `
  mutation GenerateTempPassword($userId: ID!) {
    generateTempPassword(userId: $userId)
  }
`;

export const M_INVITE_STAFF = `
  mutation InviteStaff($email: String!, $name: String!, $role: UserRole!, $branchId: String!) {
    inviteStaff(email: $email, name: $name, role: $role, branchId: $branchId)
  }
`;

export const M_UPDATE_STAFF_PROFILE = `
  mutation UpdateStaffProfile(
    $userId: ID!
    $name: String
    $email: String
    $phone: String
    $role: UserRole
    $branchId: String
    $position: String
    $isActive: Boolean
  ) {
    updateStaffProfile(
      userId: $userId
      name: $name
      email: $email
      phone: $phone
      role: $role
      branchId: $branchId
      position: $position
      isActive: $isActive
    ) {
      id name email role branchId position isActive isOnDuty phone
      branch { id name location phone }
    }
  }
`;

export const M_UPDATE_DUTY_STATUS = `
  mutation UpdateDutyStatus($userId: ID!, $isOnDuty: Boolean!) {
    updateDutyStatus(userId: $userId, isOnDuty: $isOnDuty) {
      id isOnDuty lastSeen
    }
  }
`;

export const M_RECORD_STAFF_LOGOUT = `
  mutation RecordStaffLogout($userId: ID!) {
    recordStaffLogout(userId: $userId) {
      id isOnDuty lastSeen
    }
  }
`;

export const M_UPDATE_PRODUCT_PRICES = `
  mutation UpdateProductPrices($productId: ID!, $costPrice: Float!, $sellingPrice: Float!, $purchaseItemId: ID) {
    updateProductPrices(productId: $productId, costPrice: $costPrice, sellingPrice: $sellingPrice, purchaseItemId: $purchaseItemId) {
      id name costPrice sellingPrice stockQuantity
    }
  }
`;

export const M_BULK_UPDATE_PRODUCT_PRICES = `
  mutation BulkUpdateProductPrices($updates: String!) {
    bulkUpdateProductPrices(updates: $updates) {
      id name costPrice sellingPrice stockQuantity markup
    }
  }
`;

export const M_UPDATE_PRODUCT_SUPPLIER = `
  mutation UpdateProductSupplier($productId: ID!, $supplierId: ID!) {
    updateProductSupplier(productId: $productId, supplierId: $supplierId) {
      id name supplierId
    }
  }
`;

export const M_BULK_UPDATE_PRODUCT_SUPPLIER = `
  mutation BulkUpdateProductSupplier($productIds: [ID!]!, $supplierId: ID!) {
    bulkUpdateProductSupplier(productIds: $productIds, supplierId: $supplierId) {
      id name supplierId
    }
  }
`;

export const Q_REFUND_REQUESTS = `
  query GetRefundRequests($page: Float, $limit: Float, $branchId: String) {
    refundRequests(page: $page, limit: $limit, branchId: $branchId) {
      items {
        id saleId reason status createdAt
        sale {
          id totalAmount paymentMethod branchId customerName receiptNo createdAt
          items { id quantity unitPrice total product { id name } }
        }
        requestedBy { id name }
        approvedBy { id name }
      }
      totalCount
      totalPages
      currentPage
    }
  }
`;

export const M_REQUEST_REFUND = `
  mutation RequestRefund($saleId: ID!, $reason: String!) {
    requestRefund(saleId: $saleId, reason: $reason) {
      id status reason
    }
  }
`;

export const M_APPROVE_REFUND = `
  mutation ApproveRefund($requestId: ID!) {
    approveRefund(requestId: $requestId) {
      id status
      approvedBy { id name }
    }
  }
`;

export const M_REJECT_REFUND = `
  mutation RejectRefund($requestId: ID!) {
    rejectRefund(requestId: $requestId) {
      id status
      approvedBy { id name }
    }
  }
`;

export const M_CREATE_CUSTOMER = `
  mutation CreateCustomer($name: String!, $email: String, $phone: String, $address: String) {
    createCustomer(name: $name, email: $email, phone: $phone, address: $address) {
      id name email phone loyaltyPoints totalSpent
    }
  }
`;

export const M_UPDATE_CUSTOMER = `
  mutation UpdateCustomer($id: ID!, $name: String, $email: String, $phone: String, $address: String) {
    updateCustomer(id: $id, name: $name, email: $email, phone: $phone, address: $address) {
      id name email phone loyaltyPoints totalSpent
    }
  }
`;

export const M_GENERATE_PRODUCT_IMAGE = `
  mutation GenerateProductImage($name: String!) {
    generateProductImage(name: $name)
  }
`;

export const M_REPAIR_STOCK_BRANCHES = `
  mutation RepairStockBranches {
    repairStockBranches
  }
`;

export const Q_SEARCH_PRODUCTS = `
  query SearchProducts($query: String!, $limit: Int, $branchId: String) {
    searchProducts(query: $query, limit: $limit, branchId: $branchId) {
      id name genericName brand category
      strength dosageForm sellingPrice costPrice
      stockQuantity supplierId imageUrl
      barcode nafdacNo manufacturer requiresRx isControlled isActive
    }
  }
`;

export const Q_PRESCRIPTIONS = `
  query GetPrescriptions {
    prescriptions {
      id rxNumber patientName patientAge patientPhone
      doctorName status issueDate expiryDate dispensedAt
      items { id drugName quantity dosage dispensed }
    }
  }
`;

export const Q_PURCHASES = `
  query GetPurchases {
    purchases {
      id invoiceNo invoiceDate status total branchId
      supplier { id name }
      items { id quantity unitCost total product { id name } }
    }
  }
`;

export const Q_EXPENSES = `
  query GetExpenses($page: Float, $limit: Float) {
    expenses(page: $page, limit: $limit) {
      items {
        id amount description date receiptUrl invoiceUrl paymentReceiptUrl status createdAt branchId
        category { id name }
      }
    }
  }
`;

export const Q_LEDGER = `
  query GetLedger($branchId: String!) {
    ledgerEntries(branchId: $branchId) {
      id type account amount date description
    }
  }
`;

export const Q_FINANCIAL_SUMMARY = `
  query GetFinancialSummary($branchId: String, $startDate: String!, $endDate: String!) {
    financialSummary(branchId: $branchId, startDate: $startDate, endDate: $endDate) {
      totalRevenue
      totalExpenses
      netProfit
      cogs
      supplierPayments
      outstandingPayables
      inventoryValue
      timeSeries { label revenue expenses profit }
      expenseCategories { label value }
      payablesAging { label value }
    }
  }
`;

export const Q_BUDGETS = `
  query GetBudgets($branchId: String) {
    budgets(branchId: $branchId) {
      id branchId category amount period startDate endDate notes isActive createdAt updatedAt
    }
  }
`;

export const Q_BUDGET_VS_ACTUAL = `
  query GetBudgetVsActual($branchId: String, $startDate: String!, $endDate: String!) {
    budgetVsActual(branchId: $branchId, startDate: $startDate, endDate: $endDate) {
      items { category budget actual variance }
      totalBudget
      totalActual
    }
  }
`;

export const M_CREATE_BUDGET = `
  mutation CreateBudget(
    $branchId: String!
    $category: String!
    $amount: Float!
    $period: String!
    $startDate: String!
    $endDate: String!
    $notes: String
  ) {
    createBudget(
      branchId: $branchId
      category: $category
      amount: $amount
      period: $period
      startDate: $startDate
      endDate: $endDate
      notes: $notes
    ) {
      id branchId category amount period startDate endDate notes isActive createdAt updatedAt
    }
  }
`;

export const M_UPDATE_BUDGET = `
  mutation UpdateBudget(
    $id: ID!
    $amount: Float
    $startDate: String
    $endDate: String
    $notes: String
    $isActive: Boolean
  ) {
    updateBudget(
      id: $id
      amount: $amount
      startDate: $startDate
      endDate: $endDate
      notes: $notes
      isActive: $isActive
    ) {
      id branchId category amount period startDate endDate notes isActive createdAt updatedAt
    }
  }
`;

export const M_DELETE_BUDGET = `
  mutation DeleteBudget($id: ID!) {
    deleteBudget(id: $id)
  }
`;

export const M_CREATE_PURCHASE = `
  mutation CreatePurchase(
    $branchId: String!
    $supplierId: String!
    $invoiceNo: String
    $items: [PurchaseItemInput!]!
    $tax: Float
    $autoReceive: Boolean
    $clientRef: String
  ) {
    createPurchase(
      branchId: $branchId
      supplierId: $supplierId
      invoiceNo: $invoiceNo
      items: $items
      tax: $tax
      autoReceive: $autoReceive
      clientRef: $clientRef
    ) {
      id invoiceNo total status createdAt
    }
  }
`;

export const M_CREATE_PRODUCT = `
  mutation CreateProduct(
    $name: String!
    $genericName: String
    $brand: String
    $category: DrugCategory!
    $costPrice: Float!
    $sellingPrice: Float!
    $stockQuantity: Int!
    $supplierId: String
    $strength: String
    $dosageForm: DosageForm
    $barcode: String
    $nafdacNo: String
    $requiresRx: Boolean
    $isControlled: Boolean
    $imageUrl: String
    $expiryDate: String
    $branchId: String
  ) {
    createProduct(
      name: $name
      genericName: $genericName
      brand: $brand
      category: $category
      costPrice: $costPrice
      sellingPrice: $sellingPrice
      stockQuantity: $stockQuantity
      supplierId: $supplierId
      strength: $strength
      dosageForm: $dosageForm
      barcode: $barcode
      nafdacNo: $nafdacNo
      requiresRx: $requiresRx
      isControlled: $isControlled
      imageUrl: $imageUrl
      expiryDate: $expiryDate
      branchId: $branchId
    ) {
      id name brand category sellingPrice costPrice
      stockQuantity supplierId imageUrl strength dosageForm requiresRx isControlled
      stockItems { id batchNo expiryDate quantity costPrice receivedAt isExpired }
    }
  }
`;

export const M_DELETE_PRODUCT = `
  mutation DeleteProduct($productId: ID!) {
    deleteProduct(productId: $productId)
  }
`;

export const M_UPDATE_PRODUCT_STOCK = `
  mutation UpdateProductStock($productId: ID!, $quantity: Int!, $reason: String, $clientRef: String) {
    updateProductStock(productId: $productId, quantity: $quantity, reason: $reason, clientRef: $clientRef) {
      id name stockQuantity
    }
  }
`;

export const M_UPDATE_PRODUCT = `
  mutation UpdateProduct(
    $id: ID!
    $name: String
    $genericName: String
    $brand: String
    $category: DrugCategory
    $costPrice: Float
    $sellingPrice: Float
    $supplierId: String
    $requiresRx: Boolean
    $isControlled: Boolean
    $imageUrl: String
    $dosageForm: DosageForm
    $strength: String
    $barcode: String
    $nafdacNo: String
    $expiryDate: String
    $branchId: String
  ) {
    updateProduct(
      id: $id
      name: $name
      genericName: $genericName
      brand: $brand
      category: $category
      costPrice: $costPrice
      sellingPrice: $sellingPrice
      supplierId: $supplierId
      requiresRx: $requiresRx
      isControlled: $isControlled
      imageUrl: $imageUrl
      dosageForm: $dosageForm
      strength: $strength
      barcode: $barcode
      nafdacNo: $nafdacNo
      expiryDate: $expiryDate
      branchId: $branchId
    ) {
      id name genericName brand category sellingPrice costPrice
      stockQuantity supplierId imageUrl strength dosageForm requiresRx isControlled barcode nafdacNo
      stockItems { id batchNo expiryDate quantity costPrice receivedAt isExpired }
    }
  }
`;

export const M_CREATE_SUPPLIER = `
  mutation CreateSupplier($input: CreateSupplierInput!) {
    createSupplier(input: $input) {
      id name contact phone email address tin aiScore paymentTerms onTimeRate performanceScore lastOrderDate status riskLevel
    }
  }
`;

export const M_UPDATE_SUPPLIER = `
  mutation UpdateSupplier($id: ID!, $input: CreateSupplierInput!) {
    updateSupplier(id: $id, input: $input) {
      id name contact phone email address tin aiScore paymentTerms onTimeRate performanceScore lastOrderDate status riskLevel
    }
  }
`;

export const M_DELETE_SUPPLIER = `
  mutation DeleteSupplier($id: ID!) {
    deleteSupplier(id: $id)
  }
`;

export const M_RECEIVE_INVOICE = `
  mutation ReceiveInvoice(
    $branchId: String!
    $supplierId: String!
    $invoiceNo: String!
    $invoiceDate: String!
    $dueDate: String
    $items: [PurchaseItemInput!]!
    $tax: Float
    $notes: String
    $clientRef: String
  ) {
    receiveInvoice(
      branchId: $branchId
      supplierId: $supplierId
      invoiceNo: $invoiceNo
      invoiceDate: $invoiceDate
      dueDate: $dueDate
      items: $items
      tax: $tax
      notes: $notes
      clientRef: $clientRef
    ) {
      id invoiceNo total status createdAt
    }
  }
`;

export const Q_INVOICES = `
  query GetInvoices($branchId: String, $supplierId: String) {
    invoices(branchId: $branchId, supplierId: $supplierId) {
      id invoiceNo type total paidAmount balance paymentStatus issueDate dueDate createdAt branchId
      approvalStatus
      approvedBy { id name role }
      branch { id name }
      supplier { id name }
      payments { id amount method reference notes paidAt }
      uploadedBy { id name role }
      purchase {
        id
        items {
          id quantity unitCost sellingPrice total
          product { id name costPrice }
        }
      }
    }
  }
`;

export const M_RECORD_SUPPLIER_PAYMENT = `
  mutation RecordSupplierPayment($invoiceId: ID!, $amount: Float!, $method: String!, $reference: String, $notes: String) {
    recordSupplierPayment(invoiceId: $invoiceId, amount: $amount, method: $method, reference: $reference, notes: $notes) {
      id paidAmount balance paymentStatus
      payments { id amount method paidAt }
    }
  }
`;

export const M_UPDATE_INVOICE_APPROVAL_STATUS = `
  mutation UpdateInvoiceApprovalStatus($invoiceId: ID!, $status: String!) {
    updateInvoiceApprovalStatus(invoiceId: $invoiceId, status: $status) {
      id approvalStatus approvedBy { id name role }
    }
  }
`;

export const M_ASK_NEXUS_AI = `
  mutation AskNexusAi($prompt: String!) {
    askNexusAi(prompt: $prompt)
  }
`;

export const M_GUARD_LOGIN_TOKEN_REQUEST = `
  mutation GuardLoginTokenRequest($email: String!) {
    guardLoginTokenRequest(email: $email)
  }
`;

export const M_GUARD_LOGIN_TOKEN_VERIFY = `
  mutation GuardLoginTokenVerify($email: String!) {
    guardLoginTokenVerify(email: $email)
  }
`;

export const M_GENERATE_CUSTOM_LOGIN_TOKEN = `
  mutation GenerateCustomLoginToken($email: String!) {
    generateCustomLoginToken(email: $email)
  }
`;

export const M_VERIFY_CUSTOM_LOGIN_TOKEN = `
  mutation VerifyCustomLoginToken($email: String!, $otp: String!) {
    verifyCustomLoginToken(email: $email, otp: $otp)
  }
`;

export const M_RECORD_LOGIN_TOKEN_VERIFY_ATTEMPT = `
  mutation RecordLoginTokenVerifyAttempt($email: String!, $success: Boolean!, $reason: String) {
    recordLoginTokenVerifyAttempt(email: $email, success: $success, reason: $reason)
  }
`;

export const M_CREATE_PRESCRIPTION = `
  mutation CreatePrescription(
    $branchId: String!
    $rxNumber: String!
    $patientName: String!
    $patientAge: Int
    $patientPhone: String
    $doctorName: String
    $notes: String
    $items: [PrescriptionItemInput!]
  ) {
    createPrescription(
      branchId: $branchId
      rxNumber: $rxNumber
      patientName: $patientName
      patientAge: $patientAge
      patientPhone: $patientPhone
      doctorName: $doctorName
      notes: $notes
      items: $items
    ) {
      id
      rxNumber
      patientName
      patientAge
      status
    }
  }
`;

export const M_DISPENSE_PRESCRIPTION = `
  mutation DispensePrescription($id: ID!, $dispensedById: String!) {
    dispensePrescription(id: $id, dispensedById: $dispensedById) {
      id
      status
      dispensedAt
    }
  }
`;

export const M_DELETE_INVOICE = `
  mutation DeleteInvoice($invoiceId: ID!) {
    deleteInvoice(invoiceId: $invoiceId)
  }
`;

export const M_DELETE_SALE = `
  mutation DeleteSale($saleId: ID!) {
    deleteSale(saleId: $saleId)
  }
`;


export const Q_BRANCHES = `
  query GetBranches {
    branches {
      id name location phone
    }
  }
`;

export const Q_NOTIFICATION_LOGS = `
  query NotificationLogs($limit: Int, $offset: Int, $type: String, $status: String) {
    notificationLogs(limit: $limit, offset: $offset, type: $type, status: $status) {
      id userId type channel recipientEmail recipientPhone subject content status
      emailStatus smsStatus smsProvider errorMessage createdAt
    }
  }
`;

export const Q_NOTIFICATION_STATS = `
  query NotificationStats($days: Int) {
    notificationStats(days: $days) {
      total emailSent smsSent failed
      byType { type count }
    }
  }
`;

// ─── Inter-Branch Stock Transfers ────────────────────────────────────────────

export const Q_STOCK_TRANSFERS = `
  query GetStockTransfers($branchId: String, $dateFrom: String, $dateTo: String) {
    stockTransfers(branchId: $branchId, dateFrom: $dateFrom, dateTo: $dateTo) {
      id transferNo status notes transferDate totalCost transferPrice invoiceId purchaseId
      createdAt updatedAt
      sourceBranch { id name }
      destBranch   { id name }
      initiatedBy  { id name role }
      approvedBy   { id name role }
      items {
        id quantity costPrice transferPrice total batchNo expiryDate
        product { id name genericName brand category strength dosageForm sellingPrice costPrice stockQuantity imageUrl }
      }
    }
  }
`;

export const M_INITIATE_TRANSFER = `
  mutation InitiateTransfer(
    $sourceBranchId: String!
    $destBranchId: String!
    $items: [TransferItemInput!]!
    $notes: String,
    $clientRef: String
  ) {
    initiateTransfer(sourceBranchId: $sourceBranchId, destBranchId: $destBranchId, items: $items, notes: $notes, clientRef: $clientRef) {
      id transferNo status totalCost transferPrice createdAt
      sourceBranch { id name }
      destBranch   { id name }
      items {
        id quantity costPrice transferPrice total batchNo
        product { id name stockQuantity }
      }
    }
  }
`;

export const M_APPROVE_TRANSFER = `
  mutation ApproveTransfer($transferId: ID!) {
    approveTransfer(transferId: $transferId) {
      id transferNo status invoiceId purchaseId updatedAt
      approvedBy { id name }
    }
  }
`;

export const M_REJECT_TRANSFER = `
  mutation RejectTransfer($transferId: ID!, $reason: String) {
    rejectTransfer(transferId: $transferId, reason: $reason) {
      id transferNo status updatedAt
      approvedBy { id name }
    }
  }
`;

export const M_DELETE_TRANSFER = `
  mutation DeleteTransfer($transferId: ID!) {
    deleteTransfer(transferId: $transferId)
  }
`;
