/**
 * Azzay Pharmacy NEXUS — Sync Engine
 *
 * Flushes the offline pending-sales queue to the API whenever connectivity
 * allows. Driven by the real connectivity probe (lib/connectivity.ts), not
 * navigator.onLine.
 *
 * Triggers:
 *  - startup (after auth is ready)
 *  - OFFLINE → ONLINE transition
 *  - periodic flush while online (every 60s if queue non-empty)
 *  - manualSync() from the UI
 *
 * Every sale carries a stable clientRef so the server dedupes retries —
 * a response lost mid-request can never create a duplicate sale.
 */

import { 
  getPendingSales, 
  deletePendingSale, 
  savePendingSale, 
  getKV,
  saveKV,
  type PendingSale 
} from './offline';
import { errorHandler, ErrorCategory, ErrorSeverity } from './error-handler';
import { getAuthUserId, gql } from './gql';
import { canSyncQueuedOperation, shouldQueueOfflineMutation } from './offline-ops';
import {
  uploadQueuedExpenseAttachment,
  type ExpenseAttachmentKind,
  type QueuedExpenseAttachment,
} from './expense-attachments';
import {
  startConnectivityMonitor,
  onConnectivityChange,
  isApiReachable,
  forceProbe,
} from './connectivity';
import {
  isTauri,
  nativeEnqueueSale,
  nativeListQueue,
  nativeRemoveFromQueue,
  nativeRetryQueuedSale,
  nativeSyncNow,
  nativeProbeApi,
  onNativeSyncStatus,
  onNativeConnectivity,
} from './tauri-native';

export interface SyncEvent {
  type: 'sync:start' | 'sync:progress' | 'sync:complete' | 'sync:error' | 'connection:changed';
  status: 'online' | 'offline' | 'syncing';
  pendingCount?: number;
  syncedCount?: number;
  failedCount?: number;
  message?: string;
  timestamp: number;
}

let isSyncing = false;
let syncListeners: ((event: SyncEvent) => void)[] = [];
let monitorStop: (() => void) | null = null;
let flushTimer: ReturnType<typeof setInterval> | null = null;
let started = false;

const FLUSH_INTERVAL_MS = 60_000;
const MAX_RETRIES = 10;
const PARKED_RETRY_COOLDOWN_MS = 15 * 60 * 1000;
const OFFLINE_TRANSFERS_KEY = 'offline_transfers';
const OFFLINE_SALES_KEY = 'offline_sales';

function isAuthorizationFailure(message: string): boolean {
  return /\b(?:401|403)\b|unauthorized|forbidden|invalid token|token expired/i.test(message);
}

async function updateOfflineTransfer(clientRef: string, error?: string, queued = false) {
  const transfers = (await getKV(OFFLINE_TRANSFERS_KEY) ?? []) as Array<Record<string, any>>;
  const updated = error
    ? transfers.map(transfer => transfer.id === clientRef
    ? { ...transfer, localSyncStatus: 'FAILED', localSyncError: error }
    : transfer)
    : queued
    ? transfers.map(transfer => transfer.id === clientRef
      ? { ...transfer, localSyncStatus: 'QUEUED', localSyncError: undefined }
      : transfer)
    : transfers.filter(transfer => transfer.id !== clientRef);
  await saveKV(OFFLINE_TRANSFERS_KEY, updated);
}

const M_SYNC_SALE = `
  mutation SyncSale(
    $userId: String!
    $branchId: String!
    $items: [SaleItemInput!]!
    $paymentMethod: PaymentMethod!
    $amountPaid: Float!
    $customerId: String
    $customerName: String
    $customerPhone: String
    $customerEmail: String
    $cashAmount: Float
    $momoAmount: Float
    $clientRef: String
    $soldAt: String
  ) {
    createSale(
      userId: $userId
      branchId: $branchId
      items: $items
      paymentMethod: $paymentMethod
      amountPaid: $amountPaid
      customerId: $customerId
      customerName: $customerName
      customerPhone: $customerPhone
      customerEmail: $customerEmail
      cashAmount: $cashAmount
      momoAmount: $momoAmount
      clientRef: $clientRef
      soldAt: $soldAt
    ) {
      id receiptNo totalAmount
    }
  }
`;

interface OfflineSaleSnapshot {
  id?: string;
  clientRef?: string;
  status?: string;
  _syncStatus?: string;
  _isSynced?: boolean;
  _syncOwnerId?: string;
  cashierId?: string;
  user?: { id?: string; name?: string };
  branchId?: string;
  createdAt?: string;
  timestamp?: number;
  totalAmount?: number;
  amountPaid?: number;
  paymentMethod?: string;
  cashAmount?: number;
  momoAmount?: number;
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  items?: Array<{
    productId?: string;
    quantity?: number;
    unitPrice?: number;
    product?: { id?: string; name?: string };
  }>;
}

/**
 * Restore completed local sales that no longer have an outbox row.
 * The stable clientRef makes retries safe if the server already accepted a sale.
 */
async function recoverOfflineSales(): Promise<number> {
  const cached = await getKV(OFFLINE_SALES_KEY);
  if (!cached || typeof cached !== 'object' || Array.isArray(cached)) return 0;

  const queuedIds = new Set((await getPendingSales()).map(sale => sale.id));
  if (isTauri()) {
    try {
      const nativeRows = await Promise.all([
        nativeListQueue('pending'),
        nativeListQueue('dead'),
      ]);
      for (const row of nativeRows.flat()) queuedIds.add(row.id);
    } catch (error) {
      console.error('[sync] Could not inspect native outbox during local-sale recovery:', error);
      return 0;
    }
  }

  let recovered = 0;
  for (const sale of Object.values(cached as Record<string, OfflineSaleSnapshot>)) {
    if (
      sale.status !== 'COMPLETED'
      || sale._syncStatus === 'SYNCED'
      || sale._isSynced === true
    ) continue;

    const clientRef = sale.clientRef || sale.id;
    const userId = sale._syncOwnerId || sale.cashierId || sale.user?.id;
    if (!clientRef || !userId || !sale.branchId || !sale.paymentMethod || !sale.items?.length) {
      console.error('[sync] Cannot recover incomplete local sale record:', sale.id || clientRef || 'unknown');
      continue;
    }
    if (queuedIds.has(clientRef) || (sale.id && queuedIds.has(sale.id))) continue;

    const items = sale.items.map(item => ({
      productId: item.productId || item.product?.id,
      quantity: item.quantity,
    }));
    if (items.some(item =>
      !item.productId || typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity <= 0
    )) {
      console.error(`[sync] Cannot recover local sale ${clientRef}: item details are incomplete`);
      continue;
    }

    const totalAmount = Number(sale.totalAmount);
    const amountPaid = Number(sale.amountPaid ?? sale.totalAmount);
    if (!Number.isFinite(totalAmount) || !Number.isFinite(amountPaid)) {
      console.error(`[sync] Cannot recover local sale ${clientRef}: invalid sale amounts`);
      continue;
    }

    const parsedCreatedAt = sale.createdAt ? Date.parse(sale.createdAt) : sale.timestamp;
    if (typeof parsedCreatedAt !== 'number' || !Number.isFinite(parsedCreatedAt)) {
      console.error(`[sync] Cannot recover local sale ${clientRef}: missing a valid original sale date`);
      continue;
    }
    const timestamp = parsedCreatedAt;
    const soldAt = new Date(timestamp).toISOString();
    const variables: Record<string, unknown> = {
      userId,
      branchId: sale.branchId,
      items,
      paymentMethod: sale.paymentMethod.toUpperCase(),
      amountPaid,
      customerId: sale.customerId,
      customerName: sale.customerName,
      customerPhone: sale.customerPhone,
      customerEmail: sale.customerEmail,
      cashAmount: sale.cashAmount,
      momoAmount: sale.momoAmount,
      clientRef,
      soldAt,
    };

    try {
      if (isTauri()) {
        await nativeEnqueueSale(clientRef, variables, M_SYNC_SALE, userId);
      } else {
        await savePendingSale({
          id: clientRef,
          items: sale.items.map((item, index) => ({
            productId: items[index].productId,
            name: item.product?.name || 'Product',
            qty: item.quantity!,
            price: item.unitPrice ?? 0,
          })),
          total: totalAmount,
          payment_method: sale.paymentMethod,
          cashier_name: sale.user?.name || 'Unknown',
          cashier_id: userId,
          branch_name: 'Unknown',
          branch_id: sale.branchId,
          customerId: sale.customerId,
          customerName: sale.customerName,
          customerPhone: sale.customerPhone,
          customerEmail: sale.customerEmail,
          cashAmount: sale.cashAmount,
          momoAmount: sale.momoAmount,
          timestamp,
          op: { mutation: M_SYNC_SALE, variables },
        });
      }
      queuedIds.add(clientRef);
      recovered++;
      console.warn(`[sync] Restored missing outbox entry for local sale ${clientRef} (cashier ${userId})`);
    } catch (error) {
      console.error(`[sync] Failed to restore outbox entry for local sale ${clientRef}:`, error);
    }
  }
  return recovered;
}

/**
 * Initialize the sync engine — call once from the store provider.
 * Safe to call multiple times.
 */
export async function initTauriSync() {
  if (started) return;
  started = true;
  console.log('[sync] Initializing sync engine');

  monitorStop = startConnectivityMonitor();

  // Flush whenever connectivity is (re)gained
  onConnectivityChange(status => {
    emitSyncEvent({
      type: 'connection:changed',
      status: status === 'ONLINE' ? 'online' : 'offline',
      timestamp: Date.now(),
    });
    if (status === 'ONLINE') {
      // Small settle delay — the API may just have restarted
      setTimeout(() => syncPendingSales(), 800);
    }
  });

  if (isTauri()) {
    // Native daemon owns the queue + drain loop. Bridge its status events into
    // the same SyncEvent shape the UI already listens to.
    onNativeSyncStatus(s => {
      emitSyncEvent({
        type: s.state === 'syncing' ? 'sync:progress' : 'sync:complete',
        status: s.state === 'syncing' ? 'syncing' : s.state === 'online' ? 'online' : 'offline',
        pendingCount: s.pending >= 0 ? s.pending : undefined,
        syncedCount: s.synced || undefined,
        failedCount: s.failed || undefined,
        message: s.last_error || undefined,
        timestamp: Date.now(),
      });
    }).catch(e => console.warn('[sync] native status listener failed:', e));

    onNativeConnectivity(c => {
      emitSyncEvent({
        type: 'connection:changed',
        status: c.online ? 'online' : 'offline',
        timestamp: Date.now(),
      });
    }).catch(e => console.warn('[sync] native connectivity listener failed:', e));

    // The daemon drains on its own schedule — just kick it once at startup.
    setTimeout(() => syncPendingSales().catch(error => console.error('[sync] startup sync failed:', error)), 2000);
    return;
  }

  // Browser path — JS owns the drain loop.
  flushTimer = setInterval(() => {
    if (isApiReachable()) syncPendingSales();
  }, FLUSH_INTERVAL_MS);

  // Startup flush — probe first; sync runs once the probe confirms reachability
  const reachable = await forceProbe();
  if (reachable) syncPendingSales();
}

/** Push all queued sales to the server, oldest first. */
export async function syncPendingSales(options: { retryParked?: boolean; apiReachable?: boolean } = {}): Promise<{ synced: number; failed: number; recovered: number }> {
  if (isSyncing) return { synced: 0, failed: 0, recovered: 0 };
  const authUserId = getAuthUserId();
  if (!authUserId) return { synced: 0, failed: 0, recovered: 0 };

  isSyncing = true;
  let syncedCount = 0;
  let failedCount = 0;
  let recoveredCount = 0;

  try {
    recoveredCount = await recoverOfflineSales();
    if (!(options.apiReachable ?? isApiReachable())) {
      // Kick a probe — if it succeeds, connectivity handler will call us back.
      // Recovery still runs above so local sales are safely queued while offline.
      forceProbe();
      return { synced: 0, failed: 0, recovered: recoveredCount };
    }

    if (isTauri()) {
      // Rust daemon owns the native SQLite outbox. Reconcile local completed
      // sales first, then kick the native drain; IndexedDB fallback rows drain
      // through this function below.
      try {
        await nativeSyncNow();
      } catch (error) {
        failedCount++;
        console.error('[sync] Native outbox drain failed:', error);
      }
    }

    if (isTauri()) {
      const nativeResults = await syncNativeExpenseAttachments(authUserId);
      syncedCount += nativeResults.synced;
      failedCount += nativeResults.failed;
    }

    const pendingSales = (await getPendingSales()).filter(sale => {
      const ownerUserId = sale.cashier_id
        || (typeof sale.op?.variables._syncOwnerId === 'string' ? sale.op.variables._syncOwnerId : undefined)
        || (typeof sale.op?.variables.userId === 'string' ? sale.op.variables.userId : undefined);
      return canSyncQueuedOperation(ownerUserId, authUserId);
    });
    const totalPending = pendingSales.length;

    if (totalPending === 0) {
      if (syncedCount > 0 || failedCount > 0) {
        emitSyncEvent({
          type: 'sync:complete',
          status: isApiReachable() ? 'online' : 'offline',
          syncedCount,
          failedCount,
          timestamp: Date.now(),
          message: failedCount
            ? `Synced ${syncedCount} expense request${syncedCount !== 1 ? 's' : ''}; ${failedCount} remain queued`
            : `Synced ${syncedCount} expense request${syncedCount !== 1 ? 's' : ''}`,
        });
      }
      return { synced: syncedCount, failed: failedCount, recovered: recoveredCount };
    }

    emitSyncEvent({
      type: 'sync:start',
      status: 'syncing',
      pendingCount: totalPending,
      timestamp: Date.now(),
      message: `Syncing ${totalPending} pending sale${totalPending !== 1 ? 's' : ''}…`,
    });

    for (const sale of pendingSales) {
      const retryCount = sale._retryCount || 0;
      const authPaused = isAuthorizationFailure(sale._lastError || '');
      // Rows parked after MAX_RETRIES are never abandoned: after a cooldown they
      // earn another attempt. Most "permanent" failures are transient server-side
      // bugs (bad deploy, missing table) that heal without any user action.
      const parked = retryCount >= MAX_RETRIES && !authPaused;
      const cooledDown = Date.now() - (sale._lastRetry || 0) > PARKED_RETRY_COOLDOWN_MS;
      if (parked && !cooledDown && !options.retryParked) continue;
      // Re-check reachability mid-loop — bail early if we went offline
      if (!(options.apiReachable ?? isApiReachable())) break;

      try {
        // Generic queued ops (held sales, future non-sale writes) carry their
        // own mutation+variables; regular sales map flat fields → createSale.
        if (sale.op) {
          const variables = { ...sale.op.variables };
          // Sales must keep their original date: frozen mutation copies in rows
          // queued before soldAt support are swapped for the canonical sale
          // mutation, and the sale's queue timestamp supplies the original time.
          const isSaleOp = sale.op.mutation.includes('createSale');
          if (isSaleOp && variables.soldAt == null && sale.timestamp) {
            variables.soldAt = new Date(sale.timestamp).toISOString();
          }
          const offlineLease = variables._offlineLease as
            | { deviceId?: string; tokens?: Record<string, string> }
            | undefined;
          delete variables._offlineLease;
          const offlineAttachments = variables._offlineAttachments as
            | Partial<Record<ExpenseAttachmentKind, QueuedExpenseAttachment>>
            | undefined;
          if (offlineAttachments) {
            const clientRef = String(variables.clientRef ?? sale.id);
            for (const [kind, attachment] of Object.entries(offlineAttachments) as
              [ExpenseAttachmentKind, QueuedExpenseAttachment | undefined][]) {
              if (attachment) {
                variables[kind] = await uploadQueuedExpenseAttachment(kind, attachment, clientRef);
              }
            }
            delete variables._offlineAttachments;
          }
          const result = await gql<any>(
            isSaleOp ? M_SYNC_SALE : sale.op.mutation,
            variables,
            {
              ...(sale.op.kind === 'transfer-create' ? { retryWithoutClientRef: false } : {}),
              ...(offlineLease?.deviceId && offlineLease.tokens
                ? { extraHeaders: {
                    'X-Offline-Device-ID': offlineLease.deviceId,
                    'X-Offline-Branch-Leases': JSON.stringify(offlineLease.tokens),
                  } }
                : {}),
            },
          );
          const saleCreated = isSaleOp
            ? typeof result?.createSale?.id === 'string' && result.createSale.id.length > 0
            : result && Object.keys(result).length > 0;
          if (saleCreated) {
            await deletePendingSale(sale.id);
            if (sale.op.kind === 'transfer-create') await updateOfflineTransfer(sale.id);
            syncedCount++;
            console.log(`[sync] ✅ Synced queued op ${sale.id}`);
          } else {
            throw new Error('Empty mutation response');
          }
        } else {
          const result = await gql<any>(M_SYNC_SALE, {
            userId: sale.cashier_id || 'unknown',
            branchId: sale.branch_id || 'unknown',
            items: sale.items.map(item => ({
              productId: item.productId,
              quantity: item.qty,
            })),
            paymentMethod: sale.payment_method.toUpperCase(),
            amountPaid: sale.total,
            customerId: sale.customerId || undefined,
            customerName: sale.customerName || undefined,
            customerPhone: sale.customerPhone || undefined,
            customerEmail: sale.customerEmail || undefined,
            cashAmount: sale.cashAmount || undefined,
            momoAmount: sale.momoAmount || undefined,
            clientRef: sale.id, // stable idempotency key — retries dedupe server-side
            soldAt: sale.timestamp ? new Date(sale.timestamp).toISOString() : undefined,
          });

          if (typeof result?.createSale?.id === 'string' && result.createSale.id.length > 0) {
            await deletePendingSale(sale.id);
            syncedCount++;
            console.log(`[sync] ✅ Synced sale ${sale.id} → ${result.createSale.receiptNo}`);
          } else {
            throw new Error('Sale sync returned no created sale');
          }
        }
      } catch (err: any) {
        const errorMsg: string = err?.message || 'Unknown error';
        const isNetwork = /networkerror|fetch|timeout|unreachable|premature|abort/i.test(errorMsg);

        if (isNetwork) {
          // Connectivity dropped mid-sync — stop, will resume on next ONLINE transition
          console.warn(`[sync] Network error mid-sync, pausing: ${errorMsg}`);
          forceProbe();
          break;
        }

        if (isAuthorizationFailure(errorMsg)) {
          console.warn(`[sync] Authorization required; preserving queued operation ${sale.id} for a session with sufficient role`);
          await savePendingSale({
            ...sale,
            _retryCount: 0,
            _lastError: errorMsg,
            _lastRetry: Date.now(),
          });
          if (/invalid token|token expired|401|unauthorized/i.test(errorMsg)) {
            // The session token itself is rejected — every later op would fail too.
            failedCount++;
            break;
          }
          // Role-forbidden only: skip this op but keep draining the rest —
          // otherwise one manager-only op would block the whole queue forever.
          continue;
        }

        failedCount++;
        const nextRetryCount = retryCount + 1;
        console.error(`[sync] ❌ Sale ${sale.id} failed (${nextRetryCount}/${MAX_RETRIES}):`, errorMsg);
        
        const isConflict = /conflict|out of sync/i.test(errorMsg);
        if (isConflict) {
          errorHandler.handleConflictError(sale.id, err);
        }

        const isPermanent =
          /not found|invalid|validation|unauthorized|forbidden|duplicate|insufficient|must be different|unknown argument|cannot query field/i.test(errorMsg) &&
          !isConflict;
        if (nextRetryCount >= MAX_RETRIES && isPermanent) {
          console.warn(`[sync] ⚠️ Pausing queued operation ${sale.id} after ${nextRetryCount} permanent failures`);
          if (sale.op) {
            if (sale.op.kind === 'transfer-create') await updateOfflineTransfer(sale.id, errorMsg);
            await savePendingSale({
              ...sale,
              _retryCount: nextRetryCount,
              _lastError: errorMsg,
              _lastRetry: Date.now(),
            });
          } else {
            // Never destroy sale data. Park it exactly like queued ops — a human
            // or a healed server can still recover it, and the cooldown logic
            // above retries it periodically.
            console.warn(`[sync] ⚠️ Pausing sale ${sale.id} after ${nextRetryCount} permanent failures — data preserved`);
            await savePendingSale({
              ...sale,
              _retryCount: nextRetryCount,
              _lastError: errorMsg,
              _lastRetry: Date.now(),
            });
          }
        } else {
          await savePendingSale({
            ...sale,
            _retryCount: nextRetryCount,
            _lastError: errorMsg,
            _lastRetry: Date.now(),
          });
        }
      }

      emitSyncEvent({
        type: 'sync:progress',
        status: 'syncing',
        syncedCount,
        failedCount,
        pendingCount: totalPending - syncedCount - failedCount,
        timestamp: Date.now(),
        message: `Synced ${syncedCount}/${totalPending}`,
      });
    }

    emitSyncEvent({
      type: 'sync:complete',
      status: isApiReachable() ? 'online' : 'offline',
      syncedCount,
      failedCount,
      timestamp: Date.now(),
      message: failedCount === 0
        ? `Synced ${syncedCount} sale${syncedCount !== 1 ? 's' : ''}`
        : `Synced ${syncedCount}, ${failedCount} failed`,
    });
  } finally {
    isSyncing = false;
  }

  return { synced: syncedCount, failed: failedCount, recovered: recoveredCount };
}

async function syncNativeExpenseAttachments(authUserId: string): Promise<{ synced: number; failed: number }> {
  let synced = 0;
  let failed = 0;
  let rows;
  try {
    rows = await nativeListQueue('pending');
  } catch (error) {
    console.error('[sync] Could not inspect native expense queue:', error);
    return { synced, failed: 1 };
  }
  for (const row of rows) {
    let variables: Record<string, any>;
    try {
      variables = JSON.parse(row.variables);
    } catch (error) {
      console.error(`[sync] Could not parse native queue row ${row.id}:`, error);
      failed++;
      continue;
    }
    if (!variables._offlineAttachments || !row.mutation) continue;

    const ownerUserId = variables._syncOwnerId ?? variables.userId;
    if (typeof ownerUserId !== 'string' || !canSyncQueuedOperation(ownerUserId, authUserId)) continue;
    try {
      const attachments = variables._offlineAttachments as
        Partial<Record<ExpenseAttachmentKind, QueuedExpenseAttachment>>;
      const clientRef = String(variables.clientRef ?? row.id);
      for (const [kind, attachment] of Object.entries(attachments) as
        [ExpenseAttachmentKind, QueuedExpenseAttachment | undefined][]) {
        if (attachment) {
          variables[kind] = await uploadQueuedExpenseAttachment(kind, attachment, clientRef);
        }
      }
      delete variables._offlineAttachments;
      delete variables._syncOwnerId;

      const result = await gql<any>(row.mutation, variables);
      if (!result || Object.keys(result).length === 0) throw new Error('Empty expense mutation response');
      await nativeRemoveFromQueue(row.id);
      synced++;
    } catch (error) {
      failed++;
      console.error(`[sync] Native expense request ${row.id} remains queued:`, error);
      if (/networkerror|fetch|timeout|unreachable|premature|abort/i.test(String((error as Error)?.message ?? error))) {
        break;
      }
    }
  }
  return { synced, failed };
}

export function onSyncEvent(callback: (event: SyncEvent) => void): () => void {
  syncListeners.push(callback);
  return () => { syncListeners = syncListeners.filter(l => l !== callback); };
}

function emitSyncEvent(event: SyncEvent) {
  syncListeners.forEach(listener => {
    try { listener(event); } catch (err) { console.error('[sync] listener error:', err); }
  });
}

export function getSyncStatus(): { isSyncing: boolean; isOnline: boolean } {
  return { isSyncing, isOnline: isApiReachable() };
}

/**
 * Queue a non-sale GraphQL write for offline sync.
 * Tauri → native SQLite outbox; browser → IndexedDB pending_sales with `op`.
 * `flat` supplies display fields so the queued item reads sensibly in the
 * pending-sales UI. The op drains via the same engine as offline sales.
 */
export async function enqueueOfflineOp(args: {
  clientRef: string;
  mutation: string;
  variables: Record<string, any>;
  kind?: string;
  useWebQueue?: boolean;
  flat?: Partial<PendingSale>;
  branchIds?: string[];
}): Promise<void> {
  const operationName = args.mutation.match(/mutation\s+(\w+)/)?.[1] ?? '';
  const stockWrite = ['ReceiveInvoice', 'CreatePurchase', 'InitiateTransfer', 'UpdateProductStock', 'CompletePendingSale']
    .includes(operationName);
  const inferredBranchIds = args.branchIds ?? [
    args.variables.branchId,
    args.variables.sourceBranchId,
    args.variables.destBranchId,
  ].filter((branchId): branchId is string => typeof branchId === 'string' && branchId.length > 0);
  void inferredBranchIds;
  void stockWrite;
  const queuedVariables = args.variables;
  if (isTauri() && !args.useWebQueue) {
    const { nativeEnqueueSale } = await import('./tauri-native');
    await nativeEnqueueSale(args.clientRef, queuedVariables, args.mutation, args.flat?.cashier_id);
    return;
  }
  await savePendingSale({
    id: args.clientRef,
    items: args.flat?.items ?? [],
    total: args.flat?.total ?? 0,
    payment_method: args.flat?.payment_method ?? 'N/A',
    cashier_name: args.flat?.cashier_name ?? 'Unknown',
    cashier_id: args.flat?.cashier_id,
    branch_name: args.flat?.branch_name ?? 'Unknown',
    branch_id: args.flat?.branch_id,
    customerName: args.flat?.customerName,
    timestamp: Date.now(),
    op: { mutation: args.mutation, variables: queuedVariables, kind: args.kind },
  });
}

/** True when the failure looks like connectivity, not a server rejection. */
export function isNetworkishError(err: any): boolean {
  return shouldQueueOfflineMutation(err);
}

export async function retryDeadQueue(): Promise<number> {
  if (!isTauri()) return 0;

  try {
    const authUserId = getAuthUserId();
    if (!authUserId) return 0;
    const rows = await nativeListQueue('dead');
    let retried = 0;
    for (const row of rows) {
      let variables: Record<string, unknown>;
      try {
        variables = JSON.parse(row.variables);
      } catch {
        continue;
      }
      const ownerUserId = variables._syncOwnerId ?? variables.userId;
      if (typeof ownerUserId !== 'string' || !canSyncQueuedOperation(ownerUserId, authUserId)) continue;
      await nativeRetryQueuedSale(row.id).catch(() => {});
      retried++;
    }
    return retried;
  } catch {
    return 0;
  }
}

export async function retryQueuedOperation(id: string): Promise<void> {
  const authUserId = getAuthUserId();
  if (!authUserId) throw new Error('Sign in before retrying queued operations.');

  if (isTauri()) {
    const row = (await nativeListQueue('dead')).find(item => item.id === id);
    if (!row) throw new Error(`Queued operation ${id} was not found`);
    const variables = JSON.parse(row.variables) as Record<string, unknown>;
    const ownerUserId = variables._syncOwnerId ?? variables.userId;
    if (typeof ownerUserId !== 'string' || !canSyncQueuedOperation(ownerUserId, authUserId)) {
      throw new Error('Sign in before retrying this queued operation.');
    }
    await nativeRetryQueuedSale(id);
    await updateOfflineTransfer(id, undefined, true);
    await nativeSyncNow();
    return;
  }
  const queued = (await getPendingSales()).find(sale => sale.id === id);
  if (!queued) throw new Error(`Queued operation ${id} was not found`);
  const ownerUserId = queued.cashier_id
    || (typeof queued.op?.variables._syncOwnerId === 'string' ? queued.op.variables._syncOwnerId : undefined)
    || (typeof queued.op?.variables.userId === 'string' ? queued.op.variables.userId : undefined);
  if (!canSyncQueuedOperation(ownerUserId, authUserId)) {
    throw new Error('Sign in before retrying this queued operation.');
  }
  await savePendingSale({ ...queued, _retryCount: 0, _lastError: undefined } as any);
  if (queued.op?.kind === 'transfer-create') await updateOfflineTransfer(id, undefined, true);
  await manualSync();
}

export async function manualSync(options: { retryParked?: boolean } = {}) {
  if (isTauri()) {
    const { getCurrentApiUrl } = await import('./gql');
    const reachable = await nativeProbeApi(getCurrentApiUrl()).catch(() => false);
    if (reachable) {
      await retryDeadQueue();
    }
    // syncPendingSales also restores cached local sales when the API is offline.
    return syncPendingSales({ ...options, apiReachable: reachable });
  }
  const reachable = await forceProbe();
  return syncPendingSales({ ...options, apiReachable: reachable });
}
