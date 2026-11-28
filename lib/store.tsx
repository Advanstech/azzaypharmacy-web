/**
 * Azzay Pharmacy NEXUS — Global Data Store
 * Single source of truth for all pages.
 * Fetches from the API, caches in memory, exposes typed helpers.
 */
'use client';

import {
  createContext, useContext, useEffect, useState,
  useCallback, useRef, ReactNode
} from 'react';
import {
  gql, getAuthUserId, setAuthToken,
  Q_PRODUCTS, Q_PRODUCTS_POS, Q_SUPPLIERS, Q_SALES, Q_SALES_PAGINATED, Q_SALES_PAGINATED_LEGACY, Q_STAFF, Q_ME, Q_CUSTOMERS,
  Q_PRODUCTS_BY_SUPPLIER, Q_PRESCRIPTIONS, Q_PURCHASES, Q_EXPENSES, Q_EXPENSE_CATEGORIES, Q_LEDGER, Q_FINANCIAL_SUMMARY, Q_BUDGETS, Q_BUDGET_VS_ACTUAL, Q_INVOICES, Q_REFUND_REQUESTS, Q_ALL_SHIFT_RECONCILIATIONS,
  M_CREATE_SALE, M_CREATE_PENDING_SALE, M_COMPLETE_PENDING_SALE, M_CANCEL_PENDING_SALE, M_CLOSE_TERMINAL, M_INVITE_STAFF, M_CREATE_STAFF_ACCOUNT, M_RECORD_SUPPLIER_PAYMENT, M_DELETE_INVOICE, M_DELETE_SALE,
  M_CREATE_BUDGET, M_UPDATE_BUDGET, M_DELETE_BUDGET,
  M_UPDATE_STAFF_PROFILE, M_UPDATE_DUTY_STATUS, M_GENERATE_TEMP_PASSWORD, M_DELETE_STAFF,
  M_UPDATE_PRODUCT_PRICES, M_BULK_UPDATE_PRODUCT_PRICES, M_UPDATE_PRODUCT_SUPPLIER, M_BULK_UPDATE_PRODUCT_SUPPLIER,
  M_CREATE_CUSTOMER, M_UPDATE_CUSTOMER,
  M_CREATE_PRODUCT, M_DELETE_PRODUCT, M_UPDATE_PRODUCT_STOCK, M_UPDATE_PRODUCT,
  M_CREATE_SUPPLIER, M_UPDATE_SUPPLIER, M_DELETE_SUPPLIER, M_CREATE_EXPENSE, M_REQUEST_EXPENSE,
  M_REQUEST_REFUND, M_APPROVE_REFUND, M_REJECT_REFUND,
  Q_STOCK_TRANSFERS, M_INITIATE_TRANSFER
} from './gql';
import { saveToCache, getFromCache, saveKV, getKV, savePendingSale, getPendingSales, deletePendingSale, type PendingSale } from './offline';
import { enqueueOfflineOp, initTauriSync, isNetworkishError, manualSync, onSyncEvent } from './tauri-sync';
import { getConnectivity, isApiReachable } from './connectivity';
import { isTauri, nativeEnqueueSale, nativeSetSyncAuth, nativeListQueue, nativeRemoveFromQueue } from './tauri-native';
import { MANAGERIAL_ROLES } from './branch-context';
import {
  fileToDataUrl,
  uploadExpenseAttachment,
  validateExpenseAttachment,
  type ExpenseAttachmentFiles,
  type ExpenseAttachmentKind,
  type QueuedExpenseAttachment,
} from './expense-attachments';
import { attachOfflineLeaseMetadata } from './offline-lease';

// ─── Types ────────────────────────────────────────────────────────────────────

const OFFLINE_SALES_KEY = 'offline_sales';

type PosQueueStorage = 'native' | 'indexeddb';

async function persistPosOperation(
  id: string,
  variables: Record<string, any>,
  sale: PendingSale,
  mutation?: string,
  branchIds: string[] = [],
  requireLease = false,
): Promise<PosQueueStorage> {
  // Offline lease metadata is no longer attached: the server dropped lease
  // enforcement, and requiring a lease here would have blocked offline queuing
  // entirely once cached leases expired.
  const queuedVariables = variables;
  void branchIds;
  void requireLease;
  if (isTauri()) {
    try {
      await nativeEnqueueSale(id, queuedVariables, mutation, sale.cashier_id);
      return 'native';
    } catch (error) {
      console.warn('[store] Native POS outbox unavailable; falling back to IndexedDB:', error);
    }
  }

  await savePendingSale({
    ...sale,
    id,
    op: mutation ? { mutation, variables: queuedVariables } : undefined,
  });
  return 'indexeddb';
}

async function removePosOperation(id: string, storage: PosQueueStorage): Promise<void> {
  if (storage === 'native') {
    await nativeRemoveFromQueue(id);
    return;
  }
  await deletePendingSale(id);
}

export interface StockItem {
  id: string;
  branchId: string;
  batchNo: string;
  expiryDate: string;
  quantity: number;
  costPrice: number;
  receivedAt: string;
  isExpired: boolean;
}

/**
 * Effective sellable stock for a product.
 * Prefers batch-level stockItems when present (the authoritative source —
 * `stockQuantity` can be stale or 0 on cached/offline records), otherwise
 * falls back to the aggregate `stockQuantity` field.
 */
export function getSellableStock(p: { stockQuantity?: number | null; stockItems?: StockItem[] | null }): number {
  if (Array.isArray(p.stockItems) && p.stockItems.length) {
    return p.stockItems
      .filter(si => !si.isExpired)
      .reduce((sum, si) => sum + Number(si.quantity || 0), 0);
  }
  return Number(p.stockQuantity ?? 0);
}

export interface Product {
  id: string;
  name: string;
  genericName?: string;
  brand?: string;
  category: string;
  sellingPrice: number;
  costPrice: number;
  stockQuantity: number;
  supplierId?: string;
  supplier?: { id: string; name: string };
  updatedAt?: string;
  imageUrl?: string;
  strength?: string;
  dosageForm?: string;
  requiresRx?: boolean;
  isControlled?: boolean;
  isActive?: boolean;
  branchId?: string;
  barcode?: string;
  nafdacNo?: string;
  manufacturer?: string;
  stockItems?: StockItem[];
}

function productsSnapshotKey(view: 'full' | 'pos', branchId: string | null) {
  return `products_${view}_${branchId ?? 'all'}`;
}

function scopeProductToBranch(product: Product, branchId: string | null): Product {
  if (!branchId || !Array.isArray(product.stockItems)) return product;
  const stockItems = product.stockItems.filter(item => item.branchId === branchId);
  return {
    ...product,
    stockItems,
    stockQuantity: stockItems.reduce((total, item) => total + Number(item.quantity || 0), 0),
  };
}

// Merge a branch-scoped products response into the global products_cache
// WITHOUT dropping products or batch rows belonging to other branches.
// Previously the branch response overwrote products_cache wholesale, so the
// global cache silently shrank to one branch's subset — offline branch
// switching then fell back to incomplete data.
function mergeBranchProductsIntoCache(cached: Product[] | undefined | null, fetched: Product[], branchId: string): Product[] {
  const base = Array.isArray(cached) ? [...cached] : [];
  const indexById = new Map(base.map((p, i) => [p.id, i] as const));
  for (const fp of fetched) {
    const idx = indexById.get(fp.id);
    if (idx === undefined) {
      indexById.set(fp.id, base.length);
      base.push(fp);
      continue;
    }
    const existing = base[idx];
    const existingItems = existing.stockItems ?? [];
    let stockItems: StockItem[] | undefined;
    if (Array.isArray(fp.stockItems)) {
      // Full payload — batch rows are scoped to this branch; keep other branches' rows.
      stockItems = [...existingItems.filter(item => item.branchId !== branchId), ...fp.stockItems];
    } else {
      // Lean POS payload omits batch rows entirely — preserve what we already know.
      stockItems = existingItems.length ? existingItems : undefined;
    }
    base[idx] = {
      ...existing,
      ...fp,
      stockItems,
      stockQuantity: stockItems?.length
        ? stockItems.reduce((total, item) => total + Number(item.quantity || 0), 0)
        : fp.stockQuantity,
    };
  }
  return base;
}

function decrementBranchStock(product: Product, branchId: string, quantity: number): Product {
  const hasStockRows = Boolean(product.stockItems?.length);
  const hasBranchRows = product.stockItems?.some(item => item.branchId === branchId) ?? false;
  if (hasStockRows && !hasBranchRows && product.branchId !== branchId) return product;

  if (!hasStockRows) {
    return { ...product, stockQuantity: Math.max(0, Number(product.stockQuantity || 0) - quantity) };
  }

  // FIFO across the branch's batches (earliest expiry first), mirroring the
  // server-side deduction in PosService.createSale so optimistic offline stock
  // matches what the server computes when the sale syncs. The previous version
  // subtracted the full sale quantity from EVERY batch row — with N batches the
  // local stock dropped N× too much.
  let remaining = quantity;
  const branchRows = product.stockItems!
    .filter(item => item.branchId === branchId)
    .sort((a, b) => new Date(a.expiryDate || 0).getTime() - new Date(b.expiryDate || 0).getTime());
  const deducted = new Map<string, number>();
  for (const row of branchRows) {
    if (remaining <= 0) break;
    const available = Number(row.quantity || 0);
    if (available <= 0) continue;
    const take = Math.min(available, remaining);
    deducted.set(row.id, take);
    remaining -= take;
  }
  // Oversold beyond on-hand stock: overdraft the newest batch, mirroring the
  // server's behavior of letting the last batch go negative.
  if (remaining > 0 && branchRows.length > 0) {
    const last = branchRows[branchRows.length - 1];
    deducted.set(last.id, (deducted.get(last.id) || 0) + remaining);
  }

  if (deducted.size === 0) {
    // No usable batch rows in this branch — fall back to the flat aggregate.
    return { ...product, stockQuantity: Math.max(0, Number(product.stockQuantity || 0) - quantity) };
  }

  const stockItems = product.stockItems!.map(item => {
    const take = deducted.get(item.id);
    return take ? { ...item, quantity: Number(item.quantity || 0) - take } : item;
  });
  return {
    ...product,
    stockItems,
    stockQuantity: stockItems.reduce((total, item) => total + Number(item.quantity || 0), 0),
  };
}

export interface Supplier {
  id: string;
  name: string;
  contact?: string;
  phone?: string;
  email?: string;
  address?: string;
  tin?: string;
  aiScore?: number;
  categories: string[];
  branches?: Array<{ id: string; name: string }>;
}

export interface SaleItem {
  id: string;
  quantity: number;
  unitPrice: number;
  total: number;
  batchNo: string;
  product: { id: string; name: string; category: string };
}

export interface Sale {
  id: string;
  clientRef?: string;
  totalAmount: number;
  amountPaid: number;
  change: number;
  paymentMethod: string;
  cashAmount?: number;
  momoAmount?: number;
  customerName?: string;
  customerId?: string;
  customerPhone?: string;
  customerEmail?: string;
  receiptNo?: string;
  subtotal?: number;
  discountAmt?: number;
  discountReason?: string;
  nhil?: number;
  getfund?: number;
  covid19Levy?: number;
  vat?: number;
  nhisClaimNo?: string;
  status?: string;
  profitMargin?: number;
  averageItemValue?: number;
  customerType?: string;
  notes?: string;
  isRefunded?: boolean;
  refundReason?: string;
  refundedAt?: string;
  createdAt: string;
  cashierId?: string;
  branchId?: string;
  branchName?: string;
  _syncOwnerId?: string;
  _syncStatus?: 'SYNCED' | 'PENDING';
  _isSynced?: boolean;
  user?: { id: string; name: string; role: string };
  items: SaleItem[];
}

export interface StaffMember {
  id: string;
  supabaseId: string;
  email: string;
  phone?: string;
  name: string;
  avatarUrl?: string;
  role: string;
  branchId?: string;
  isOnDuty: boolean;
  lastSeen?: string;
  position?: string;
  isActive: boolean;
  branch?: { id: string; name: string; location?: string; phone?: string };
}

export interface Customer {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  loyaltyPoints?: number;
  totalSpent?: number;
  createdAt?: string;
}

export interface RefundRequest {
  id: string;
  saleId: string;
  reason: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  createdAt: string;
  sale: Partial<Sale>;
  requestedBy: { id: string; name: string };
  approvedBy?: { id: string; name: string };
}

export interface TerminalReport {
  cashierName: string;
  branchName: string;
  totalSales: number;
  cashSales: number;
  momoSales: number;
  cardSales: number;
  nhisSales: number;
  creditSales: number;
  transactionCount: number;
  closingTime: string;
}

export interface RxItem {
  id: string;
  drugName: string;
  quantity: number;
  dosage?: string;
  dispensed: boolean;
}

export interface Prescription {
  id: string;
  rxNumber: string;
  patientName: string;
  patientAge?: number;
  patientPhone?: string;
  doctorName?: string;
  status: string;
  issueDate: string;
  expiryDate: string;
  dispensedAt?: string;
  notes?: string;
  items: RxItem[];
  createdAt: string;
  branchId?: string;
}

export interface PurchaseItem {
  id: string;
  quantity: number;
  unitCost: number;
  total: number;
  batchNo?: string;
  expiryDate?: string;
  product?: { id: string; name: string };
}

export interface Purchase {
  id: string;
  invoiceNo?: string;
  invoiceDate: string;
  status: string;
  total: number;
  branchId?: string;
  supplier?: { id: string; name: string };
  items: PurchaseItem[];
  createdAt: string;
}

export interface ExpenseCategory {
  id: string;
  name: string;
}

export interface Expense {
  id: string;
  amount: number;
  description: string;
  date: string;
  receiptUrl?: string;
  invoiceUrl?: string;
  paymentReceiptUrl?: string;
  category?: ExpenseCategory;
  status: string;
  branchId?: string;
  queued?: boolean;
  createdAt: string;
}

export interface ShiftReconciliation {
  id: string;
  totalRevenue: number;
  physicalCash: number;
  digitalPayments: number;
  discrepancy: number;
  notes?: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  branchId?: string;
  branch?: { id: string; name: string };
  pharmacist?: { id: string; name: string };
  approvedBy?: { id: string; name: string };
  createdAt: string;
}

export interface InvoicePayment {
  id: string;
  invoiceId: string;
  amount: number;
  method: string;
  reference?: string;
  notes?: string;
  paidAt?: string;
  createdAt: string;
}

export interface Invoice {
  id: string;
  invoiceNo: string;
  branchId?: string;
  supplierId: string;
  purchaseId?: string;
  type: string;
  issueDate: string;
  dueDate?: string;
  subtotal: number;
  vat: number;
  total: number;
  paidAmount: number;
  balance: number;
  paymentStatus: string;
  notes?: string;
  createdAt: string;
  supplier?: { id: string; name: string; contact?: string; phone?: string; email?: string };
  payments?: InvoicePayment[];
  uploadedBy?: { id: string; name: string; role: string };
  approvalStatus?: string;
  approvedBy?: { id: string; name: string; role: string };
  purchase?: {
    id: string;
    items: {
      id: string;
      quantity: number;
      unitCost: number;
      sellingPrice?: number;
      total: number;
      product: {
        id: string;
        name: string;
        costPrice?: number;
        basePrice?: number;
      }
    }[];
  };
}

export interface LedgerEntry {
  id: string;
  type: 'DEBIT' | 'CREDIT';
  account: string;
  amount: number;
  date: string;
  description: string;
  saleId?: string;
  ref?: string;
  supplier?: string;
  category?: string;
  paymentMethod?: string;
}

export interface FinancialTimeSeries {
  label: string;
  revenue: number;
  expenses: number;
  profit: number;
}

export interface ExpenseCategoryBreakdown {
  label: string;
  value: number;
}

export interface PayableAgingBucket {
  label: string;
  value: number;
}

export interface FinancialSummary {
  totalRevenue: number;
  totalExpenses: number;
  netProfit: number;
  cogs: number;
  supplierPayments: number;
  outstandingPayables: number;
  inventoryValue: number;
  timeSeries: FinancialTimeSeries[];
  expenseCategories: ExpenseCategoryBreakdown[];
  payablesAging: PayableAgingBucket[];
}

export interface Budget {
  id: string;
  branchId: string;
  category: string;
  amount: number;
  period: 'MONTHLY' | 'QUARTERLY' | 'YEARLY';
  startDate: string;
  endDate: string;
  notes?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BudgetVsActualItem {
  category: string;
  budget: number;
  actual: number;
  variance: number;
}

export interface BudgetVsActualSummary {
  items: BudgetVsActualItem[];
  totalBudget: number;
  totalActual: number;
}

export interface StockTransferItem {
  id: string;
  quantity: number;
  costPrice: number;
  transferPrice: number;
  total: number;
  batchNo?: string;
  expiryDate?: string;
  product?: Product;
}

export interface StockTransfer {
  id: string;
  transferNo: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'RECEIVED';
  notes?: string;
  transferDate: string;
  totalCost: number;
  transferPrice: number;
  invoiceId?: string;
  purchaseId?: string;
  sourceBranch?: { id: string; name: string };
  destBranch?: { id: string; name: string };
  initiatedBy?: { id: string; name: string; role?: string };
  approvedBy?: { id: string; name: string; role?: string };
  items: StockTransferItem[];
  createdAt: string;
  updatedAt: string;
  localSyncStatus?: 'QUEUED' | 'FAILED';
  localSyncError?: string;
}

export interface StockMovement {
  id: string;
  productId: string;
  productName: string;
  type: 'in' | 'out' | 'adjustment';
  quantity: number;
  reason: string;
  reference?: string;
  user?: string;
  date: string;
  branchId?: string;
  branchName?: string;
  supplierId?: string;
  supplierName?: string;
}

export interface CartItem {
  product: Product;
  quantity: number;
}

// ─── Store Context ─────────────────────────────────────────────────────────────

interface StoreState {
  // Data
  products: Product[];
  suppliers: Supplier[];
  sales: Sale[];
  staff: StaffMember[];
  customers: Customer[];
  me: StaffMember | null;

  // Loading states
  loadingProducts: boolean;
  loadingSuppliers: boolean;
  loadingSales: boolean;
  loadingStaff: boolean;
  loadingCustomers: boolean;

  // ERP modules
  prescriptions: Prescription[];
  purchases: Purchase[];
  invoices: Invoice[];
  expenses: Expense[];
  shiftReconciliations: ShiftReconciliation[];
  ledger: LedgerEntry[];
  stockTransfers: StockTransfer[];
  loadingPrescriptions: boolean;
  loadingPurchases: boolean;
  loadingInvoices: boolean;
  loadingExpenses: boolean;
  loadingShiftReconciliations: boolean;
  loadingLedger: boolean;
  loadingTransfers: boolean;
  expenseCategories: ExpenseCategory[];
  loadingExpenseCategories: boolean;
  financialSummary: FinancialSummary | null;
  loadingFinancialSummary: boolean;
  budgets: Budget[];
  loadingBudgets: boolean;
  budgetVsActual: BudgetVsActualSummary | null;
  loadingBudgetVsActual: boolean;

  // Errors
  error: string | null;
  syncStatus: 'idle' | 'syncing' | 'error';

  // Derived / computed
  lowStockProducts: Product[];
  todaySales: Sale[];
  todayRevenue: number;
  todayTransactions: number;

  // Refetch helpers
  refetchProducts: (branchId?: string | null) => Promise<void>;
  refetchProductsPOS: (branchId?: string | null) => Promise<void>;
  refetchSuppliers: (branchId?: string | null) => Promise<void>;
  refetchSales: (branchId?: string, dateFrom?: string, dateTo?: string) => Promise<void>;
  refetchStaff: () => Promise<void>;
  refetchCustomers: () => Promise<void>;
  refetchPrescriptions: () => Promise<void>;
  refetchPurchases: () => Promise<void>;
  refetchInvoices: (branchId?: string | null) => Promise<void>;
  refetchExpenses: () => Promise<void>;
  refetchShiftReconciliations: (branchId?: string | null) => Promise<void>;
  refetchLedger: (branchId?: string | null) => Promise<void>;
  refetchExpenseCategories: () => Promise<void>;
  refetchTransfers: (branchId?: string | null, dateFrom?: string, dateTo?: string) => Promise<void>;
  createStockTransfer: (args: {
    sourceBranch: { id: string; name: string };
    destBranch: { id: string; name: string };
    items: Array<{ product: Product; quantity: number; transferPrice: number }>;
    notes?: string;
  }) => Promise<StockTransfer>;
  refetchFinancialSummary: (branchId?: string, startDate?: string, endDate?: string) => Promise<void>;
  refetchBudgets: (branchId?: string) => Promise<void>;
  refetchBudgetVsActual: (branchId?: string, startDate?: string, endDate?: string) => Promise<void>;
  refetchAll: () => Promise<void>;

  // Mutations
  createSale: (args: {
    items: CartItem[];
    paymentMethod: string;
    amountPaid: number;
    branchId?: string | null;
    branchName?: string;
    cashAmount?: number;
    momoAmount?: number;
    clientRef?: string;
    customerId?: string;
    customerName?: string;
    customerPhone?: string;
    customerEmail?: string;
  }) => Promise<Sale>;

  createPendingSale: (args: {
    items: CartItem[];
    branchId?: string | null;
    branchName?: string;
    customerId?: string;
    customerName?: string;
    customerPhone?: string;
    customerEmail?: string;
  }) => Promise<Sale>;

  completePendingSale: (args: {
    saleId: string;
    sale?: Sale;
    paymentMethod: string;
    amountPaid: number;
    cashAmount?: number;
    momoAmount?: number;
  }) => Promise<Sale>;

  cancelPendingSale: (saleId: string) => Promise<boolean>;

  closeTerminal: (physicalCash?: number, digitalPayments?: number, notes?: string) => Promise<TerminalReport>;

  inviteStaff: (args: {
    email: string;
    name: string;
    role: string;
    branchId: string;
  }) => Promise<boolean>;

  createStaffAccount: (args: {
    email: string;
    password: string;
    name: string;
    role: string;
    branchId: string;
    position?: string;
  }) => Promise<string>;

  updateStaffProfile: (args: {
    userId: string;
    name?: string;
    email?: string;
    phone?: string;
    role?: string;
    branchId?: string;
    position?: string;
    isActive?: boolean;
  }) => Promise<StaffMember>;

  updateDutyStatus: (userId: string, isOnDuty: boolean) => Promise<void>;
  deleteStaff: (userId: string) => Promise<boolean>;

  generateTempPassword: (userId: string) => Promise<string>;

  updateProductPrices: (productId: string, costPrice: number, sellingPrice: number) => Promise<Product>;
  bulkUpdateProductPrices: (updates: Array<{ productId: string; costPrice: number; sellingPrice: number }>) => Promise<Product[]>;
  updateProductFull: (productData: any) => Promise<Product>;
  updateProductSupplier: (productId: string, supplierId: string) => Promise<void>;
  bulkUpdateProductSupplier: (productIds: string[], supplierId: string) => Promise<void>;

  createCustomer: (args: {
    name: string;
    email?: string;
    phone?: string;
    address?: string;
  }) => Promise<Customer>;

  updateCustomer: (args: {
    id: string;
    name?: string;
    email?: string;
    phone?: string;
    address?: string;
  }) => Promise<Customer>;

  refundRequests: RefundRequest[];
  refetchRefundRequests: (branchId?: string | null) => Promise<void>;
  requestRefund: (saleId: string, reason: string) => Promise<void>;
  approveRefund: (requestId: string) => Promise<void>;
  rejectRefund: (requestId: string) => Promise<void>;

  getProductsBySupplier: (supplierId: string, branchId?: string) => Promise<Product[]>;

  // Stock movements (local log derived from sales + purchases)
  stockMovements: StockMovement[];

  // Product CRUD
  createProduct: (args: {
    name: string;
    genericName?: string;
    brand?: string;
    category: string;
    costPrice: number;
    sellingPrice: number;
    stockQuantity: number;
    supplierId?: string;
    strength?: string;
    dosageForm?: string;
    barcode?: string;
    nafdacNo?: string;
    requiresRx?: boolean;
    isControlled?: boolean;
    imageUrl?: string;
    expiryDate?: string;
    branchId?: string;
  }, options?: { queueOffline?: boolean }) => Promise<Product>;

  deleteProduct: (productId: string) => Promise<void>;

  adjustProductStock: (productId: string, quantity: number, reason: string) => Promise<void>;

  // Supplier CRUD
  createSupplier: (args: {
    name: string;
    contact?: string;
    phone?: string;
    email?: string;
    address?: string;
    tin?: string;
    categories?: string[];
    paymentTerms?: string;
  }, options?: { queueOffline?: boolean }) => Promise<Supplier>;

  updateSupplier: (args: {
    id: string;
    name?: string;
    contact?: string;
    phone?: string;
    email?: string;
    address?: string;
    tin?: string;
    categories?: string[];
    paymentTerms?: string;
  }) => Promise<Supplier>;

  deleteSupplier: (id: string) => Promise<void>;

  // Invoice Management
  recordSupplierPayment: (invoiceId: string, amount: number, method: string, reference?: string, notes?: string) => Promise<Invoice>;
  deleteInvoice: (invoiceId: string) => Promise<void>;
  deleteSale: (saleId: string) => Promise<boolean>;

  // Financials
  createExpense: (args: {
    branchId?: string;
    categoryId: string;
    amount: number;
    description: string;
    date: string;
    attachments?: ExpenseAttachmentFiles;
  }) => Promise<Expense>;
  requestExpense: (args: {
    branchId?: string;
    categoryId: string;
    amount: number;
    description: string;
    date: string;
    attachments?: ExpenseAttachmentFiles;
  }) => Promise<Expense>;

  createBudget: (args: {
    branchId?: string;
    category: string;
    amount: number;
    period: 'MONTHLY' | 'QUARTERLY' | 'YEARLY';
    startDate: string;
    endDate: string;
    notes?: string;
  }) => Promise<Budget>;

  updateBudget: (id: string, args: {
    amount?: number;
    startDate?: string;
    endDate?: string;
    notes?: string;
    isActive?: boolean;
  }) => Promise<Budget>;

  deleteBudget: (id: string) => Promise<void>;
}

const StoreContext = createContext<StoreState | null>(null);

// ─── Provider ─────────────────────────────────────────────────────────────────

export function StoreProvider({ children, token }: { children: ReactNode; token?: string | null }) {
  const [products, setProducts] = useState<Product[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  // Monotonic counter guarding refetchSales against out-of-order resolution
  // (see refetchSales below for details).
  const salesRequestIdRef = useRef(0);
  const productsRequestIdRef = useRef(0);
  const suppliersRequestIdRef = useRef(0);
  const invoicesRequestIdRef = useRef(0);
  const transferRequestIdRef = useRef(0);
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [me, setMe] = useState<StaffMember | null>(null);

  const [loadingProducts, setLoadingProducts] = useState(true);
  const [loadingSuppliers, setLoadingSuppliers] = useState(true);
  const [loadingSales, setLoadingSales] = useState(true);
  const [loadingStaff, setLoadingStaff] = useState(true);
  const [loadingCustomers, setLoadingCustomers] = useState(true);
  const [prescriptions, setPrescriptions] = useState<Prescription[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [shiftReconciliations, setShiftReconciliations] = useState<ShiftReconciliation[]>([]);
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [loadingPrescriptions, setLoadingPrescriptions] = useState(false);
  const [loadingPurchases, setLoadingPurchases] = useState(false);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loadingInvoices, setLoadingInvoices] = useState(false);
  const [loadingExpenses, setLoadingExpenses] = useState(false);
  const [loadingShiftReconciliations, setLoadingShiftReconciliations] = useState(false);
  const [loadingLedger, setLoadingLedger] = useState(false);
  const [expenseCategories, setExpenseCategories] = useState<ExpenseCategory[]>([]);
  const [loadingExpenseCategories, setLoadingExpenseCategories] = useState(false);
  const [financialSummary, setFinancialSummary] = useState<FinancialSummary | null>(null);
  const [loadingFinancialSummary, setLoadingFinancialSummary] = useState(false);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [loadingBudgets, setLoadingBudgets] = useState(false);
  const [budgetVsActual, setBudgetVsActual] = useState<BudgetVsActualSummary | null>(null);
  const [loadingBudgetVsActual, setLoadingBudgetVsActual] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'error'>('idle');
  const [stockMovements, setStockMovements] = useState<StockMovement[]>([]);
  const [refundRequests, setRefundRequests] = useState<RefundRequest[]>([]);
  const [stockTransfers, setStockTransfers] = useState<StockTransfer[]>([]);
  const [loadingTransfers, setLoadingTransfers] = useState(false);

  // ── Fetchers ──────────────────────────────────────────────────────────────

  const refetchTransfers = useCallback(async (branchId?: string | null, dateFrom?: string, dateTo?: string) => {
    const requestId = ++transferRequestIdRef.current;
    setLoadingTransfers(true);
    const matchesScope = (transfer: StockTransfer) => {
      if (branchId && transfer.sourceBranch?.id !== branchId && transfer.destBranch?.id !== branchId) return false;
      const date = new Date(transfer.transferDate || transfer.createdAt);
      if (dateFrom && date < new Date(`${dateFrom}T00:00:00`)) return false;
      if (dateTo && date > new Date(`${dateTo}T23:59:59`)) return false;
      return true;
    };
    try {
      let localTransfers = ((await getKV('offline_transfers')) || []) as StockTransfer[];
      if (isTauri()) {
        try {
          const deadOps = await nativeListQueue('dead');
          const deadById = new Map(deadOps.map(operation => [operation.id, operation.last_error]));
          localTransfers = localTransfers.map(transfer => {
            const error = deadById.get(transfer.id);
            return error
              ? { ...transfer, localSyncStatus: 'FAILED', localSyncError: error }
              : transfer;
          });
          await saveKV('offline_transfers', localTransfers);
        } catch (error) {
          console.warn('[store] Failed to inspect native transfer queue:', error);
        }
      }
      const scopedLocal = localTransfers.filter(matchesScope);
      if (requestId === transferRequestIdRef.current) setStockTransfers(scopedLocal);

      const data = await gql<{ stockTransfers: StockTransfer[] }>(Q_STOCK_TRANSFERS, {
        branchId: branchId ?? undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
      });
      const serverTransfers = data.stockTransfers ?? [];
      const serverIds = new Set(serverTransfers.map(transfer => transfer.id));
      const confirmedLocalIds = new Set(
        localTransfers.filter(transfer => serverIds.has(transfer.id)).map(transfer => transfer.id),
      );
      if (confirmedLocalIds.size) {
        await saveKV('offline_transfers', localTransfers.filter(transfer => !confirmedLocalIds.has(transfer.id)));
      }
      if (requestId === transferRequestIdRef.current) {
        setStockTransfers([
          ...scopedLocal.filter(transfer => !serverIds.has(transfer.id)),
          ...serverTransfers,
        ]);
      }
    } catch (e: any) {
      console.warn('[store] stockTransfers fetch failed:', e.message);
    } finally {
      if (requestId === transferRequestIdRef.current) setLoadingTransfers(false);
    }
  }, []);

  const createStockTransfer = useCallback(async (args: {
    sourceBranch: { id: string; name: string };
    destBranch: { id: string; name: string };
    items: Array<{ product: Product; quantity: number; transferPrice: number }>;
    notes?: string;
  }): Promise<StockTransfer> => {
    const clientRef = crypto.randomUUID();
    const variables = {
      clientRef,
      sourceBranchId: args.sourceBranch.id,
      destBranchId: args.destBranch.id,
      notes: args.notes || undefined,
      items: args.items.map(item => ({
        productId: item.product.id,
        quantity: item.quantity,
        transferPrice: item.transferPrice,
      })),
    };

    const queueLocally = async (): Promise<StockTransfer> => {
      const sourceProducts = products.map(product => {
        const item = args.items.find(entry => entry.product.id === product.id);
        return item ? decrementBranchStock(product, args.sourceBranch.id, item.quantity) : product;
      });

      for (const item of args.items) {
        const source = products.find(product => product.id === item.product.id) ?? item.product;
        const hasStockRows = Boolean(source.stockItems?.length);
        const hasBranchRows = source.stockItems?.some(stock => stock.branchId === args.sourceBranch.id) ?? false;
        const available = hasStockRows
          ? source.stockItems!
            .filter(stock => stock.branchId === args.sourceBranch.id)
            .reduce((total, stock) => total + Math.max(0, Number(stock.quantity || 0)), 0)
          : source.branchId === args.sourceBranch.id
            ? Math.max(0, Number(source.stockQuantity || 0))
            : 0;
        if ((hasStockRows && !hasBranchRows) || available < item.quantity) {
          throw new Error(`Not enough cached stock for ${item.product.name} at ${args.sourceBranch.name}. Reconnect and refresh stock before transferring.`);
        }
      }

      const createdAt = new Date().toISOString();
      const transfer: StockTransfer = {
        id: clientRef,
        transferNo: `OFFLINE-${clientRef.slice(0, 8).toUpperCase()}`,
        status: 'PENDING',
        localSyncStatus: 'QUEUED',
        notes: args.notes,
        transferDate: createdAt,
        createdAt,
        updatedAt: createdAt,
        totalCost: args.items.reduce((sum, item) => sum + item.product.costPrice * item.quantity, 0),
        transferPrice: args.items.reduce((sum, item) => sum + item.transferPrice * item.quantity, 0),
        sourceBranch: args.sourceBranch,
        destBranch: args.destBranch,
        initiatedBy: me ? { id: me.id, name: me.name, role: me.role } : undefined,
        items: args.items.map((item, index) => ({
          id: `${clientRef}-${index}`,
          quantity: item.quantity,
          costPrice: item.product.costPrice,
          transferPrice: item.transferPrice,
          total: item.quantity * item.transferPrice,
          product: item.product,
        })),
      };

      await enqueueOfflineOp({
        clientRef,
        mutation: M_INITIATE_TRANSFER,
        variables,
        kind: 'transfer-create',
        flat: {
          total: transfer.transferPrice,
          payment_method: 'TRANSFER',
          cashier_name: me?.name || 'Unknown',
          cashier_id: me?.id,
          branch_name: args.sourceBranch.name,
          branch_id: args.sourceBranch.id,
        },
      });

      const stored = ((await getKV('offline_transfers')) || []) as StockTransfer[];
      await saveKV('offline_transfers', [...stored.filter(entry => entry.id !== clientRef), transfer]);
      setStockTransfers(current => [transfer, ...current.filter(entry => entry.id !== clientRef)]);

      // Reserve source stock on this device while the queued transfer awaits
      // server validation. The server remains authoritative across devices.
      setProducts(sourceProducts);
      try {
        const cachedProducts = await getFromCache('products_cache') as Product[];
        if (cachedProducts.length) {
          const cachedUpdated = cachedProducts.map(product => {
            const item = args.items.find(entry => entry.product.id === product.id);
            return item ? decrementBranchStock(product, args.sourceBranch.id, item.quantity) : product;
          });
          await saveToCache('products_cache', cachedUpdated);
        }
        await Promise.all([
          saveKV(productsSnapshotKey('full', args.sourceBranch.id), sourceProducts),
          saveKV(productsSnapshotKey('pos', args.sourceBranch.id), sourceProducts),
        ]);
      } catch (error) {
        console.warn('[store] Failed to persist offline transfer stock reservation:', error);
      }
      if (isApiReachable()) manualSync().catch(err => console.warn('[store] Transfer sync failed:', err));
      return transfer;
    };

    if (typeof navigator !== 'undefined' && !navigator.onLine) return queueLocally();

    try {
      const result = await gql<{ initiateTransfer: StockTransfer }>(M_INITIATE_TRANSFER, variables, { timeout: 8000 });
      return result.initiateTransfer;
    } catch (error) {
      if (!isNetworkishError(error)) throw error;
      return queueLocally();
    }
  }, [me]);

  const refetchProducts = useCallback(async (branchId?: string | null) => {
    const requestId = ++productsRequestIdRef.current;
    setLoadingProducts(true);
    try {
      const cacheScopeBranchId: string | null = branchId === undefined
        ? (MANAGERIAL_ROLES.includes(me?.role ?? '') ? null : me?.branchId ?? null)
        : branchId;
      const branchSnapshot = await getKV(productsSnapshotKey('full', cacheScopeBranchId)) as Product[] | undefined;
      const cached = branchSnapshot ?? await getFromCache('products_cache');
      const scopedCached = branchSnapshot
        ? branchSnapshot
        : cacheScopeBranchId
          ? cached.filter((p: any) => p.branchId === cacheScopeBranchId || p.stockItems?.some((item: any) => item.branchId === cacheScopeBranchId))
          : cached;
      if (requestId === productsRequestIdRef.current) {
        setProducts(scopedCached.map((product: Product) => scopeProductToBranch(product, cacheScopeBranchId)));
      }

      const data = await gql<{ products: Product[] }>(Q_PRODUCTS, { branchId: branchId || undefined });
      if (data.products) {
        if (requestId === productsRequestIdRef.current) setProducts(data.products);
        if (cacheScopeBranchId) {
          const cachedNow = await getFromCache('products_cache') as Product[] | undefined;
          await saveToCache('products_cache', mergeBranchProductsIntoCache(cachedNow, data.products, cacheScopeBranchId));
        } else {
          await saveToCache('products_cache', data.products);
        }
        await saveKV(productsSnapshotKey('full', cacheScopeBranchId), data.products);
        await saveKV(productsSnapshotKey('pos', cacheScopeBranchId), data.products);
      }
    } catch (e: any) {
      console.warn('[store] products fetch failed:', e.message);
      if (e.message.includes('Unauthorized')) {
        setError('Session expired. Please log out and back in to sync NEXUS data.');
      }
    } finally {
      if (requestId === productsRequestIdRef.current) setLoadingProducts(false);
    }
  }, [me?.branchId, me?.role]);

  // Lean POS product fetch — skips stockItems relation for faster payload
  const refetchProductsPOS = useCallback(async (branchId?: string | null) => {
    const requestId = ++productsRequestIdRef.current;
    setLoadingProducts(true);
    try {
      const cacheScopeBranchId: string | null = branchId === undefined
        ? (MANAGERIAL_ROLES.includes(me?.role ?? '') ? null : me?.branchId ?? null)
        : branchId;
      const branchSnapshot = await getKV(productsSnapshotKey('pos', cacheScopeBranchId)) as Product[] | undefined;
      const cached = branchSnapshot ?? await getFromCache('products_cache');
      const scopedCached = branchSnapshot
        ? branchSnapshot
        : cacheScopeBranchId
          ? cached.filter((p: any) => p.branchId === cacheScopeBranchId || p.stockItems?.some((item: any) => item.branchId === cacheScopeBranchId))
          : cached;
      if (requestId === productsRequestIdRef.current) {
        setProducts(scopedCached.map((product: Product) => scopeProductToBranch(product, cacheScopeBranchId)));
      }

      const data = await gql<{ products: Product[] }>(Q_PRODUCTS_POS, { branchId: branchId || undefined });
      if (data.products) {
        // The lean payload omits stockItems. If a detail view (e.g. inventory)
        // already loaded batch rows, carry them forward so this refresh doesn't
        // wipe them. The cache write uses the same merge so offline inventory
        // keeps batch detail too.
        const fetched = data.products;
        const preserveBatches = (prev: Product[] | undefined, batchBranchId: string | null) => {
          if (!prev?.length) return fetched;
          const byId = new Map(prev.map(p => [p.id, p]));
          return fetched.map(p => {
            const old = byId.get(p.id);
            if (!old?.stockItems?.length) return p;
            const stockItems = batchBranchId
              ? old.stockItems.filter(item => item.branchId === batchBranchId)
              : old.stockItems;
            return { ...p, stockItems };
          });
        };
        const branchProducts = preserveBatches(scopedCached, cacheScopeBranchId);
        if (requestId === productsRequestIdRef.current) setProducts(branchProducts);
        const cachedNow = await getFromCache('products_cache') as Product[] | undefined;
        if (cacheScopeBranchId) {
          await saveToCache('products_cache', mergeBranchProductsIntoCache(cachedNow, branchProducts, cacheScopeBranchId));
        } else {
          await saveToCache('products_cache', preserveBatches(cachedNow, null));
        }
        await saveKV(productsSnapshotKey('pos', cacheScopeBranchId), branchProducts);
      }
    } catch (e: any) {
      console.warn('[store] products (POS) fetch failed:', e.message);
      if (e.message.includes('Unauthorized')) {
        setError('Session expired. Please log out and back in to sync NEXUS data.');
      }
    } finally {
      if (requestId === productsRequestIdRef.current) setLoadingProducts(false);
    }
  }, [me?.branchId, me?.role]);

  const refetchSuppliers = useCallback(async (branchId?: string | null) => {
    const requestId = ++suppliersRequestIdRef.current;
    setLoadingSuppliers(true);
    try {
      const cacheScopeBranchId: string | null = branchId === undefined
        ? (MANAGERIAL_ROLES.includes(me?.role ?? '') ? null : me?.branchId ?? null)
        : branchId;
      const cacheKey = `suppliers_cache_${cacheScopeBranchId ?? 'all'}`;
      const branchSnapshot = await getKV(cacheKey) as Supplier[] | undefined;
      const cached = branchSnapshot ?? await getKV('suppliers_cache') as Supplier[] | undefined;
      const scopedCached = branchSnapshot
        ? branchSnapshot
        : cacheScopeBranchId
          ? (cached ?? []).filter(supplier =>
            !supplier.branches?.length || supplier.branches.some(branch => branch.id === cacheScopeBranchId)
          )
          : cached;
      if (requestId === suppliersRequestIdRef.current && scopedCached) setSuppliers(scopedCached);
      const data = await gql<{ suppliers: Supplier[] }>(Q_SUPPLIERS, { branchId: cacheScopeBranchId ?? undefined });
      const nextSuppliers = data.suppliers ?? [];
      if (requestId === suppliersRequestIdRef.current) setSuppliers(nextSuppliers);
      await Promise.all([
        saveKV(cacheKey, nextSuppliers),
        saveKV('suppliers_cache', nextSuppliers),
      ]);
    } catch (e: any) {
      console.warn('[store] suppliers fetch failed:', e.message);
    } finally {
      if (requestId === suppliersRequestIdRef.current) setLoadingSuppliers(false);
    }
  }, [me?.branchId, me?.role]);

  // Re-inject locally-held sales that haven't synced yet, and retire
  // placeholders whose clientRef now exists server-side (synced PENDING sale).
  const mergeHeldSales = async (
    serverSales: Sale[],
    ownerUserId: string | null,
    branchId?: string,
  ): Promise<Sale[]> => {
    try {
      const serverRefs = new Set(serverSales.map(s => s.clientRef).filter(Boolean));

      const held = ((await getKV('held_sales')) || {}) as Record<string, { sale: Sale; variables: any }>;
      const entries = Object.values(held);
      const remaining: typeof entries = [];
      let changed = false;
      for (const h of entries) {
        const saleOwnerId = h.sale.cashierId || h.sale.user?.id || h.variables?.userId;
        if (saleOwnerId === ownerUserId && h.sale.clientRef && serverRefs.has(h.sale.clientRef)) changed = true;
        else remaining.push(h);
      }
      if (changed) {
        await saveKV('held_sales', Object.fromEntries(remaining.map(h => [h.sale.clientRef!, h])));
      }

      // Completed-offline sales that haven't reached the server yet. They must
      // survive reloads/restarts so cashiers still see them in history.
      const offline = ((await getKV(OFFLINE_SALES_KEY)) || {}) as Record<string, Sale>;
      const offlineRemaining = Object.values(offline);
      let offlineChanged = false;

      const currentHeldSales = remaining
        .filter(h =>
          (h.sale.cashierId || h.sale.user?.id || h.variables?.userId) === ownerUserId
          && (!branchId || h.sale.branchId === branchId)
          && !offlineRemaining.some(sale =>
            sale.clientRef === h.sale.clientRef
            && sale.status === 'COMPLETED'
            && sale._syncStatus === 'PENDING'
            && (sale._syncOwnerId || sale.cashierId || sale.user?.id) === ownerUserId
          )
        )
        .map(h => h.sale);
      const localOverlays = new Map<string, Sale>();
      const currentOfflineSales: Sale[] = [];
      const offlineToKeep: Sale[] = [];
      for (const sale of offlineRemaining) {
        const saleOwnerId = sale._syncOwnerId || sale.cashierId || sale.user?.id;
        if (saleOwnerId !== ownerUserId) {
          offlineToKeep.push(sale);
          continue;
        }
        const serverSale = serverSales.find(server =>
          server.id === sale.id || (!!sale.clientRef && server.clientRef === sale.clientRef)
        );
        if (serverSale) {
          if (
            sale._syncStatus === 'PENDING'
            && sale.status === 'COMPLETED'
            && serverSale.status !== 'COMPLETED'
          ) {
            localOverlays.set(serverSale.id, sale);
            offlineToKeep.push(sale);
          } else {
            offlineChanged = true;
          }
          continue;
        }

        offlineToKeep.push(sale);
        if (!branchId || sale.branchId === branchId) currentOfflineSales.push(sale);
      }
      if (offlineChanged) {
        await saveKV(OFFLINE_SALES_KEY, Object.fromEntries(offlineToKeep.map(s => [s.clientRef || s.id, s])));
      }

      return [
        ...currentHeldSales,
        ...currentOfflineSales,
        ...serverSales.map(sale => localOverlays.get(sale.id) ?? sale),
      ];
    } catch {
      return serverSales;
    }
  };

  const refetchSales = useCallback(async (branchId?: string, dateFrom?: string, dateTo?: string) => {
    // Guard against out-of-order resolution: multiple pages/components can call
    // refetchSales with different ranges in quick succession (e.g. navigating
    // from Sales → Analytics while an older, narrower-range fetch is still
    // in flight). Without this, whichever request resolves LAST wins and can
    // silently overwrite fresher/wider data with stale/narrow results.
    const requestId = ++salesRequestIdRef.current;
    setLoadingSales(true);
    const rangeKey = dateFrom || dateTo ? `${dateFrom}_${dateTo}` : '';
    const ownerUserId = getAuthUserId();
    const cacheKey = ['sales_cache', ownerUserId || 'unknown-user', branchId || '', rangeKey].filter(Boolean).join('_');
    try {
      // Serve stale cache instantly so dashboard paints immediately
      const cached = await getKV(cacheKey);
      if (cached?.length && requestId === salesRequestIdRef.current) setSales(await mergeHeldSales(cached, ownerUserId, branchId));

      // No cap — return all sales in the requested range. Revenue totals
      // are computed from this list, so capping it undercounts long ranges.
      // Server-side aggregation (salesSummary query) is used for KPIs on
      // the sales page; this list is for the transactions table.
      const variables = {
        limit: undefined,
        offset: 0,
        branchId: branchId ?? undefined,
        dateFrom: dateFrom ?? undefined,
        dateTo: dateTo ?? undefined,
      };

      let data: { sales: Sale[] } | null = null;
      try {
        data = await gql<{ sales: Sale[] }>(Q_SALES_PAGINATED, variables);
      } catch (e: any) {
        const msg = (e?.message || '').toLowerCase();
        if (msg.includes('cashamount') || msg.includes('momoamount')) {
          console.warn('[store] API missing cashAmount/momoAmount; falling back to legacy sales query');
          data = await gql<{ sales: Sale[] }>(Q_SALES_PAGINATED_LEGACY, variables);
        } else {
          throw e;
        }
      }

      if (data?.sales) {
        if (requestId === salesRequestIdRef.current) setSales(await mergeHeldSales(data.sales, ownerUserId, branchId));
        await saveKV(cacheKey, data.sales);
      }
    } catch (e: any) {
      console.warn('[store] sales fetch failed:', e.message);
      if (requestId === salesRequestIdRef.current) {
        const cached = await getKV(cacheKey);
        const cachedSales = Array.isArray(cached) ? cached as Sale[] : [];
        setSales(await mergeHeldSales(cachedSales, ownerUserId, branchId));
      }
    } finally {
      if (requestId === salesRequestIdRef.current) setLoadingSales(false);
    }
  }, []);

  const refetchStaff = useCallback(async () => {
    setLoadingStaff(true);
    const authUserId = getAuthUserId();
    try {
      const [staffCached, meCached] = await Promise.all([
        getFromCache('staff_cache'),
        getKV(`me_${authUserId || 'unknown-user'}`),
      ]);
      if (getAuthUserId() !== authUserId) return;
      if (staffCached?.length) setStaff(staffCached);
      // Hydrate `me` from cache immediately — lets the app boot offline with the
      // last known session identity before the network call resolves (or fails).
      if (meCached) setMe(meCached);

      const [staffData, meData] = await Promise.all([
        gql<{ staff: StaffMember[] }>(Q_STAFF),
        gql<{ me: StaffMember }>(Q_ME),
      ]);
      if (getAuthUserId() !== authUserId) return;
      if (staffData.staff) {
        setStaff(staffData.staff);
        await saveToCache('staff_cache', staffData.staff);
      }
      setMe(meData.me ?? null);
      if (meData.me && authUserId) await saveKV(`me_${authUserId}`, meData.me);
    } catch (e: any) {
      console.warn('[store] staff fetch failed:', e.message);
      if (e.message.includes('Unauthorized') || e.message.includes('not authenticated')) {
        setError('Your session has expired. Please log out and sign in again to view the staff list.');
      }
    } finally {
      setLoadingStaff(false);
    }
  }, []);

  const refetchCustomers = useCallback(async () => {
    setLoadingCustomers(true);
    try {
      const cached = await getKV('customers_cache');
      if (cached?.length) setCustomers(cached);
      const data = await gql<{ customers: Customer[] }>(Q_CUSTOMERS);
      setCustomers(data.customers ?? []);
      await saveKV('customers_cache', data.customers ?? []);
    } catch (e: any) {
      console.warn('[store] customers fetch failed:', e.message);
    } finally {
      setLoadingCustomers(false);
    }
  }, []);

  const refetchPrescriptions = useCallback(async () => {
    setLoadingPrescriptions(true);
    try {
      const cached = await getKV('prescriptions_cache');
      if (cached?.length) setPrescriptions(cached);
      const data = await gql<{ prescriptions: Prescription[] }>(Q_PRESCRIPTIONS);
      setPrescriptions(data.prescriptions ?? []);
      await saveKV('prescriptions_cache', data.prescriptions ?? []);
    } catch (e: any) {
      console.warn('[store] prescriptions fetch failed:', e.message);
    } finally {
      setLoadingPrescriptions(false);
    }
  }, []);

  const refetchPurchases = useCallback(async () => {
    setLoadingPurchases(true);
    try {
      const cached = await getKV('purchases_cache');
      if (cached?.length) setPurchases(cached);
      const data = await gql<{ purchases: Purchase[] }>(Q_PURCHASES);
      setPurchases(data.purchases ?? []);
      await saveKV('purchases_cache', data.purchases ?? []);
    } catch (e: any) {
      console.warn('[store] purchases fetch failed:', e.message);
    } finally {
      setLoadingPurchases(false);
    }
  }, []);

  const refetchInvoices = useCallback(async (branchId?: string | null) => {
    const requestId = ++invoicesRequestIdRef.current;
    setLoadingInvoices(true);
    try {
      // Fetch branchId directly from Q_ME rather than relying on `me` React state
      // (which may not have updated yet when called from refetchAll)
      // `null` = all branches; `undefined` = use current user's branch
      let effectiveBranchId: string | null | undefined = branchId === undefined ? me?.branchId : branchId;
      if (effectiveBranchId === undefined) {
        const meData = await gql<{ me: { branchId: string | null } }>(`query Me { me { branchId } }`);
        effectiveBranchId = meData.me?.branchId ?? null;
      }
      if (effectiveBranchId === undefined) {
        console.warn('[store] refetchInvoices: no branchId — skipping');
        return;
      }
      const cacheKey = `invoices_cache_${effectiveBranchId ?? 'all'}`;
      const cached = await getKV(cacheKey);
      if (requestId === invoicesRequestIdRef.current && Array.isArray(cached)) setInvoices(cached);
      const data = await gql<{ invoices: Invoice[] }>(Q_INVOICES, { branchId: effectiveBranchId });
      if (requestId === invoicesRequestIdRef.current) setInvoices(data.invoices ?? []);
      await saveKV(cacheKey, data.invoices ?? []);
    } catch (e: any) {
      console.warn('[store] invoices fetch failed:', e.message);
    } finally {
      if (requestId === invoicesRequestIdRef.current) setLoadingInvoices(false);
    }
  }, [me?.branchId]);

  const refetchExpenses = useCallback(async () => {
    setLoadingExpenses(true);
    try {
      const cached = await getKV('expenses_cache');
      if (cached?.length) setExpenses(cached);
      const data = await gql<{ expenses: { items: Expense[] } }>(Q_EXPENSES, { page: 1, limit: 10000 });
      const items = data.expenses?.items ?? [];
      setExpenses(items);
      await saveKV('expenses_cache', items);
    } catch (e: any) {
      console.warn('[store] expenses fetch failed:', e.message);
    } finally {
      setLoadingExpenses(false);
    }
  }, []);

  const refetchShiftReconciliations = useCallback(async (branchId?: string | null) => {
    setLoadingShiftReconciliations(true);
    try {
      const cacheKey = `shift_reconciliations_${branchId ?? 'all'}`;
      const cached = await getKV(cacheKey);
      if (cached?.length) setShiftReconciliations(cached);
      const data = await gql<{ allShiftReconciliations: ShiftReconciliation[] }>(Q_ALL_SHIFT_RECONCILIATIONS, { branchId: branchId ?? undefined });
      setShiftReconciliations(data.allShiftReconciliations ?? []);
      await saveKV(cacheKey, data.allShiftReconciliations ?? []);
    } catch (e: any) {
      console.warn('[store] shift reconciliations fetch failed:', e.message);
    } finally {
      setLoadingShiftReconciliations(false);
    }
  }, []);

  const refetchExpenseCategories = useCallback(async () => {
    setLoadingExpenseCategories(true);
    try {
      const cached = await getKV('expense_categories_cache');
      if (cached?.length) setExpenseCategories(cached);
      const data = await gql<{ expenseCategories: ExpenseCategory[] }>(Q_EXPENSE_CATEGORIES);
      setExpenseCategories(data.expenseCategories ?? []);
      await saveKV('expense_categories_cache', data.expenseCategories ?? []);
    } catch (e: any) {
      console.warn('[store] expense categories fetch failed:', e.message);
    } finally {
      setLoadingExpenseCategories(false);
    }
  }, []);

  const refetchLedger = useCallback(async (branchId?: string | null) => {
    const effectiveBranchId = branchId || me?.branchId;
    if (!effectiveBranchId) return;
    setLoadingLedger(true);
    try {
      const cacheKey = `ledger_cache_${effectiveBranchId}`;
      const cached = await getKV(cacheKey);
      if (cached?.length) setLedger(cached);
      const data = await gql<{ ledgerEntries: LedgerEntry[] }>(Q_LEDGER, { branchId: effectiveBranchId });
      setLedger(data.ledgerEntries ?? []);
      await saveKV(cacheKey, data.ledgerEntries ?? []);
    } catch (e: any) {
      console.warn('[store] ledger fetch failed:', e.message);
    } finally {
      setLoadingLedger(false);
    }
  }, [me?.branchId]);

  const refetchFinancialSummary = useCallback(async (branchId?: string, startDate?: string, endDate?: string) => {
    const effectiveBranchId = branchId || me?.branchId;
    if (!effectiveBranchId || !startDate || !endDate) return;
    setLoadingFinancialSummary(true);
    try {
      const cacheKey = `financial_summary_${effectiveBranchId}_${startDate}_${endDate}`;
      const cached = await getKV(cacheKey);
      if (cached) setFinancialSummary(cached);
      const data = await gql<{ financialSummary: FinancialSummary }>(Q_FINANCIAL_SUMMARY, { branchId: effectiveBranchId, startDate, endDate });
      setFinancialSummary(data.financialSummary ?? null);
      await saveKV(cacheKey, data.financialSummary ?? null);
    } catch (e: any) {
      console.warn('[store] financial summary fetch failed:', e.message);
    } finally {
      setLoadingFinancialSummary(false);
    }
  }, [me?.branchId]);

  const refetchBudgets = useCallback(async (branchId?: string) => {
    const effectiveBranchId = branchId || me?.branchId;
    setLoadingBudgets(true);
    try {
      const cacheKey = `budgets_cache_${effectiveBranchId ?? 'all'}`;
      const cached = await getKV(cacheKey);
      if (cached?.length) setBudgets(cached);
      const data = await gql<{ budgets: Budget[] }>(Q_BUDGETS, { branchId: effectiveBranchId });
      setBudgets(data.budgets ?? []);
      await saveKV(cacheKey, data.budgets ?? []);
    } catch (e: any) {
      console.warn('[store] budgets fetch failed:', e.message);
    } finally {
      setLoadingBudgets(false);
    }
  }, [me?.branchId]);

  const refetchBudgetVsActual = useCallback(async (branchId?: string, startDate?: string, endDate?: string) => {
    const effectiveBranchId = branchId || me?.branchId;
    if (!effectiveBranchId || !startDate || !endDate) return;
    setLoadingBudgetVsActual(true);
    try {
      const cacheKey = `budget_actual_${effectiveBranchId}_${startDate}_${endDate}`;
      const cached = await getKV(cacheKey);
      if (cached) setBudgetVsActual(cached);
      const data = await gql<{ budgetVsActual: BudgetVsActualSummary }>(Q_BUDGET_VS_ACTUAL, { branchId: effectiveBranchId, startDate, endDate });
      setBudgetVsActual(data.budgetVsActual ?? null);
      await saveKV(cacheKey, data.budgetVsActual ?? null);
    } catch (e: any) {
      console.warn('[store] budget vs actual fetch failed:', e.message);
    } finally {
      setLoadingBudgetVsActual(false);
    }
  }, [me?.branchId]);
  const refetchRefundRequests = useCallback(async (branchId?: string | null) => {
    try {
      const cacheKey = `refund_requests_${branchId ?? 'all'}`;
      const cached = await getKV(cacheKey);
      if (cached?.length) setRefundRequests(cached);
      const data = await gql<{ refundRequests: { items: RefundRequest[] } }>(Q_REFUND_REQUESTS, { page: 1, limit: 1000, branchId: branchId ?? undefined });
      const items = data.refundRequests?.items || [];
      setRefundRequests(items);
      await saveKV(cacheKey, items);
    } catch (err: any) {
      console.error('Failed to fetch refund requests', err);
    }
  }, []);

  const refetchAll = useCallback(async () => {
    setSyncStatus('syncing');
    setError(null);
    try {
      // ── Phase 1: Dashboard-critical — all fired simultaneously ─────
      // Staff, products and sales launch together. me?.branchId-dependent
      // calls (invoices, ledger) are deferred to phase 2.
      // Products uses the lean POS payload (no stockItems — inventory and
      // other detail pages self-fetch the full query on mount), and sales is
      // a rolling 30-day window that covers dashboard/end-of-day needs;
      // pages needing deeper history (refunds, accounting, sales report)
      // fetch their own range.
      const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString();
      const now = new Date().toISOString();
      await Promise.all([
        refetchStaff(),
        refetchProductsPOS(),
        refetchSales(undefined, thirtyDaysAgo, now),
      ]);

      setSyncStatus('idle');

      // ── Phase 2: ERP modules — staggered background loading to avoid DB pool spikes ──
      setTimeout(async () => {
        try {
          await Promise.all([refetchSuppliers(), refetchCustomers()]);
          await Promise.all([refetchPrescriptions(), refetchPurchases()]);
          await Promise.all([refetchInvoices(), refetchExpenses()]);
          await Promise.all([
            refetchShiftReconciliations(),
            refetchExpenseCategories(),
            refetchLedger(),
            refetchRefundRequests(),
          ]);
        } catch (err) {
          console.warn('[store] Background ERP sync failed:', err);
        }
      }, 150);
    } catch (err) {
      console.error('[store] Sync failed:', err);
      setSyncStatus('error');
    }
  }, [refetchProductsPOS, refetchSuppliers, refetchSales, refetchStaff, refetchCustomers, refetchPrescriptions, refetchPurchases, refetchInvoices, refetchExpenses, refetchShiftReconciliations, refetchExpenseCategories, refetchLedger, refetchRefundRequests]);

  const prevAuthUserIdRef = useRef<string | null | undefined>(undefined);

  // Refresh identity-scoped data when accounts change, but not on token refreshes.
  useEffect(() => {
    setAuthToken(token ?? null);
    const authUserId = getAuthUserId(token ?? null);
    const previousUserId = prevAuthUserIdRef.current;
    prevAuthUserIdRef.current = authUserId;

    if (previousUserId !== undefined && previousUserId !== authUserId) {
      salesRequestIdRef.current++;
      setSales([]);
      setMe(null);
    }

    if (authUserId && authUserId !== previousUserId) {
      console.log('[store] Authenticated user changed — initiating data sync');
      try {
        initTauriSync().catch(err => console.warn('[store] Tauri sync init failed:', err));
      } catch (err) {
        console.warn('[store] Tauri not available, running web-only mode');
      }
      refetchAll();
    }
  }, [token, refetchAll]);

  // ── Pull-sync: after reconnecting or after queued writes are pushed, re-pull
  // server data so changes made at other branches arrive without a restart.
  const refetchAllRef = useRef(refetchAll);
  useEffect(() => { refetchAllRef.current = refetchAll; }, [refetchAll]);
  useEffect(() => {
    if (!token) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (delay: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { refetchAllRef.current().catch(() => { }); }, delay);
    };
    const off = onSyncEvent(e => {
      if (e.type === 'connection:changed' && e.status === 'online') schedule(2500);
      else if (e.type === 'sync:complete' && (e.syncedCount ?? 0) > 0) schedule(1500);
    });
    return () => { off(); if (timer) clearTimeout(timer); };
  }, [token]);

  // ── Idle-aware refresh: poll only after 15 min of user inactivity ─────────
  // Resets on any mouse, keyboard, touch, or scroll activity.
  // POS has its own manual Sync button — this covers dashboard / sales pages only.
  useEffect(() => {
    if (!token) return;

    const IDLE_MS = 15 * 60 * 1000; // 15 minutes
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const runPoll = async () => {
      if (document.visibilityState !== 'visible') return;
      try { await Promise.all([refetchSales(), refetchProducts()]); } catch { /* silent */ }
    };

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(runPoll, IDLE_MS);
    };

    const ACTIVITY_EVENTS = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll', 'visibilitychange'] as const;
    ACTIVITY_EVENTS.forEach(e => window.addEventListener(e, resetIdle, { passive: true }));

    // Start the first idle countdown
    resetIdle();

    return () => {
      if (idleTimer) clearTimeout(idleTimer);
      ACTIVITY_EVENTS.forEach(e => window.removeEventListener(e, resetIdle));
    };
  }, [token, refetchSales, refetchProducts]);

  // ── Derived ───────────────────────────────────────────────────────────────

  const lowStockProducts = products.filter(p => p.stockQuantity <= 10);

  // "Today" = actual calendar today. Never fall back to the most recent sale date
  // as that causes data integrity issues (yesterday's sales labelled as "Today").
  const todayStr = new Date().toDateString();
  const todaySales = sales.filter(s => new Date(s.createdAt).toDateString() === todayStr);
  // Exclude refunded/voided sales from revenue — they still have positive
  // totalAmount but the money was returned to the customer.
  const todayRevenue = todaySales
    .filter(s => !s.status || s.status === 'COMPLETED')
    .reduce((sum, s) => sum + s.totalAmount, 0);
  const todayTransactions = todaySales.filter(s => !s.status || s.status === 'COMPLETED').length;

  // ── Mutations ─────────────────────────────────────────────────────────────

  const resolveTransactionBranchId = useCallback((requestedBranchId?: string | null) => {
    if (MANAGERIAL_ROLES.includes(me?.role ?? '')) {
      if (!requestedBranchId) {
        throw new Error('Select a specific branch before processing a POS transaction.');
      }
      return requestedBranchId;
    }
    if (!me?.branchId) {
      throw new Error('The signed-in operator does not have an assigned branch.');
    }
    return me.branchId;
  }, [me?.branchId, me?.role]);

  const createSale = useCallback(async (args: {
    items: CartItem[];
    paymentMethod: string;
    amountPaid: number;
    branchId?: string | null;
    branchName?: string;
    cashAmount?: number;
    momoAmount?: number;
    clientRef?: string;
    customerId?: string;
    customerName?: string;
    customerPhone?: string;
    customerEmail?: string;
  }): Promise<Sale> => {
    if (!me) throw new Error('Not authenticated');
    const saleBranchId = resolveTransactionBranchId(args.branchId);

    // Real API reachability (probe-based), not just navigator.onLine.
    // PROBING counts as "try online" — the sale queues safely if the fetch fails.
    const conn = getConnectivity();
    const online = conn === 'ONLINE' || (conn === 'PROBING' && navigator.onLine !== false);
    if (!online) {
      console.warn('[store] ⚠️ API unreachable — saving sale locally');
    }

    // Stable idempotency key for THIS sale — sent to the server on every attempt.
    // If a response is lost mid-request, the retry dedupes server-side instead of
    // creating a duplicate sale + double stock decrement.
    const clientRef = args.clientRef || `sale-${crypto.randomUUID()}`;

    const variables = {
      userId: me.id,
      branchId: saleBranchId,
      items: args.items.map(i => ({ productId: i.product.id, quantity: i.quantity })),
      paymentMethod: args.paymentMethod.toUpperCase(),
      amountPaid: args.amountPaid,
      cashAmount: args.cashAmount,
      momoAmount: args.momoAmount,
      customerId: args.customerId,
      customerName: args.customerName,
      customerPhone: args.customerPhone,
      customerEmail: args.customerEmail,
      clientRef,
      soldAt: new Date().toISOString(),
    };

    // Calculate total amount for both online and offline paths
    const totalAmount = args.items.reduce((sum, i) => sum + i.product.sellingPrice * i.quantity, 0);
    const now = new Date().toISOString();
    const pendingRecord: PendingSale = {
      id: clientRef,
      items: args.items.map(i => ({
        productId: i.product.id,
        name: i.product.name,
        qty: i.quantity,
        price: i.product.sellingPrice,
      })),
      total: totalAmount,
      payment_method: args.paymentMethod,
      cashier_name: me.name || 'Unknown',
      cashier_id: me.id,
      branch_name: args.branchName || me.branch?.name || (typeof me.branch === 'string' ? me.branch : 'Unknown'),
      branch_id: saleBranchId,
      customerId: args.customerId,
      customerName: args.customerName,
      customerPhone: args.customerPhone,
      customerEmail: args.customerEmail,
      cashAmount: args.cashAmount,
      momoAmount: args.momoAmount,
      timestamp: Date.now(),
    };
    const offlineSale: Sale = {
      id: clientRef,
      clientRef,
      branchId: saleBranchId,
      cashierId: me.id,
      totalAmount,
      amountPaid: args.amountPaid,
      change: Math.max(0, args.amountPaid - totalAmount),
      paymentMethod: args.paymentMethod,
      cashAmount: args.cashAmount,
      momoAmount: args.momoAmount,
      status: 'COMPLETED',
      customerName: args.customerName || 'Walk-in',
      customerId: args.customerId,
      customerPhone: args.customerPhone,
      customerEmail: args.customerEmail,
      createdAt: now,
      user: { id: me.id, name: me.name, role: me.role },
      items: args.items.map(i => ({
        id: `item-${crypto.randomUUID()}`,
        quantity: i.quantity,
        unitPrice: i.product.sellingPrice,
        total: i.product.sellingPrice * i.quantity,
        batchNo: 'OFFLINE',
        product: { id: i.product.id, name: i.product.name, category: i.product.category },
      })),
      _isSynced: false,
      _syncStatus: 'PENDING',
    };

    // Persist before the request so a timeout, app restart, or lost response
    // cannot leave an accepted transaction without a retryable outbox record.
    const queueStorage = await persistPosOperation(
      clientRef,
      variables,
      pendingRecord,
      M_CREATE_SALE,
      [saleBranchId],
      !online,
    );
    const offlineSales = ((await getKV(OFFLINE_SALES_KEY)) || {}) as Record<string, Sale>;
    offlineSales[clientRef] = offlineSale;
    await saveKV(OFFLINE_SALES_KEY, offlineSales);

    let newSale = offlineSale;
    let isSynced = false;
    if (online) {
      try {
        console.log('[store] 📤 Sending createSale mutation...', variables);
        const data = await gql<{ createSale: Sale }>(
          M_CREATE_SALE,
          variables,
          { timeout: 8000, attempts: 1 },
        );
        if (!data?.createSale) throw new Error('Sale creation returned no sale data');
        newSale = { ...data.createSale, branchId: saleBranchId };
        isSynced = true;
        try {
          await removePosOperation(clientRef, queueStorage);
        } catch (error) {
          console.warn('[store] Sale synced but its outbox record could not be removed; idempotent retry will reconcile it:', error);
        }
        delete offlineSales[clientRef];
        await saveKV(OFFLINE_SALES_KEY, offlineSales);
        console.log('[store] ✅ Sale synced to backend!', { id: newSale.id, total: newSale.totalAmount });
      } catch (err: any) {
        const { isNetworkishError } = await import('./tauri-sync');
        if (isNetworkishError(err) || !isApiReachable()) {
          console.warn('[store] Network error detected — durable POS sale remains queued for automatic sync:', err?.message);
        } else {
          try {
            await removePosOperation(clientRef, queueStorage);
          } catch (cleanupError) {
            console.error('[store] Could not remove rejected sale from the outbox:', cleanupError);
          }
          delete offlineSales[clientRef];
          await saveKV(OFFLINE_SALES_KEY, offlineSales);
          throw err;
        }
      }
    } else {
      console.warn('[store] 📱 Sale saved locally (offline mode). Will sync when connection is restored.');
    }

    if (!isSynced && isApiReachable()) {
      manualSync().catch(err => console.warn('[store] Manual offline sync failed:', err));
    }

    newSale._isSynced = isSynced;
    newSale._syncStatus = isSynced ? 'SYNCED' : 'PENDING';

    // Optimistically update local state
    setSales(prev => [newSale, ...prev]);

    // Decrement product stock locally and record movements
    const newMovements: StockMovement[] = [];
    setProducts(prev => prev.map(p => {
      const soldItem = args.items.find(i => i.product.id === p.id);
      if (!soldItem) return p;
      newMovements.push({
        id: `mv-${Date.now()}-${p.id}`,
        productId: p.id,
        productName: p.name,
        type: 'out',
        quantity: soldItem.quantity,
        reason: `Sale - Receipt #${newSale.id}`,
        reference: newSale.id,
        user: me?.name,
        date: new Date().toISOString(),
        branchId: saleBranchId,
        branchName: args.branchName || me?.branch?.name || (typeof me?.branch === 'string' ? me.branch : ''),
      });
      return decrementBranchStock(p, saleBranchId, soldItem.quantity);
    }));
    if (newMovements.length > 0) {
      setStockMovements(prev => [...newMovements, ...prev].slice(0, 200));
    }

    // Update only the sold branch's stock in the durable cache. The cache can
    // contain batch rows for other branches that must remain untouched.
    try {
      const applySaleDecrement = (list: Product[]) => list.map(p => {
        const soldItem = args.items.find(i => i.product.id === p.id);
        return soldItem ? decrementBranchStock(p, saleBranchId, soldItem.quantity) : p;
      });
      const cached = await getFromCache('products_cache');
      const source = cached.length ? cached as Product[] : products;
      await saveToCache('products_cache', applySaleDecrement(source));
      for (const view of ['full', 'pos'] as const) {
        const key = productsSnapshotKey(view, saleBranchId);
        const snapshot = await getKV(key) as Product[] | undefined;
        if (snapshot?.length) await saveKV(key, applySaleDecrement(snapshot));
      }
    } catch (error) {
      console.warn('[store] Failed to persist branch stock adjustment:', error);
    }

    // Schedule background re-sync after sale completes
    // Short delay to let the DB transaction commit before re-fetching
    setTimeout(() => {
      refetchSales(saleBranchId).catch(() => { });
      refetchProducts(saleBranchId).catch(() => { });
      refetchLedger(saleBranchId).catch(() => { });
    }, 500);

    return newSale;
  }, [me, products, refetchSales, refetchProducts, refetchLedger, resolveTransactionBranchId]);

  const createPendingSale = useCallback(async (args: {
    items: CartItem[];
    branchId?: string | null;
    branchName?: string;
    customerId?: string;
    customerName?: string;
    customerPhone?: string;
    customerEmail?: string;
  }): Promise<Sale> => {
    if (!me) throw new Error('Not authenticated');
    if (args.items.length === 0) throw new Error('Cannot hold an empty cart');
    const saleBranchId = resolveTransactionBranchId(args.branchId);

    const totalAmount = args.items.reduce((sum, i) => sum + i.product.sellingPrice * i.quantity, 0);
    const clientRef = crypto.randomUUID();

    const variables = {
      userId: me.id,
      branchId: saleBranchId,
      items: args.items.map(i => ({ productId: i.product.id, quantity: i.quantity })),
      customerId: args.customerId,
      customerName: args.customerName,
      customerPhone: args.customerPhone,
      customerEmail: args.customerEmail,
      clientRef,
    };

    const conn = getConnectivity();
    const online = conn === 'ONLINE' || (conn === 'PROBING' && navigator.onLine !== false);
    const localSale: Sale = {
      id: `held-${clientRef}`,
      clientRef,
      branchId: saleBranchId,
      branchName: args.branchName || me.branch?.name || (typeof me.branch === 'string' ? me.branch : 'Unknown'),
      cashierId: me.id,
      totalAmount,
      amountPaid: 0,
      change: 0,
      status: 'PENDING',
      paymentMethod: 'CASH',
      customerName: args.customerName || 'Walk-in',
      customerId: args.customerId,
      customerPhone: args.customerPhone,
      customerEmail: args.customerEmail,
      createdAt: new Date().toISOString(),
      user: { id: me.id, name: me.name, role: me.role },
      items: args.items.map(i => ({
        id: `item-${crypto.randomUUID()}`,
        quantity: i.quantity,
        unitPrice: i.product.sellingPrice,
        total: i.product.sellingPrice * i.quantity,
        batchNo: 'HELD',
        product: { id: i.product.id, name: i.product.name, category: i.product.category },
      })),
    };
    const pendingRecord: PendingSale = {
      id: clientRef,
      items: args.items.map(i => ({
        productId: i.product.id,
        name: i.product.name,
        qty: i.quantity,
        price: i.product.sellingPrice,
      })),
      total: totalAmount,
      payment_method: 'CASH',
      cashier_name: me.name || 'Unknown',
      cashier_id: me.id,
      branch_name: args.branchName || me.branch?.name || (typeof me.branch === 'string' ? me.branch : 'Unknown'),
      branch_id: saleBranchId,
      customerId: args.customerId,
      customerName: args.customerName,
      customerPhone: args.customerPhone,
      customerEmail: args.customerEmail,
      timestamp: Date.now(),
    };
    const queueStorage = await persistPosOperation(clientRef, variables, pendingRecord, M_CREATE_PENDING_SALE);
    const held = ((await getKV('held_sales')) || {}) as Record<string, any>;
    held[clientRef] = { sale: localSale, variables };
    await saveKV('held_sales', held);

    let newSale = localSale;
    let isSynced = false;
    if (online) {
      try {
        console.log('[store] 📤 Sending createPendingSale mutation...', variables);
        const data = await gql<{ createPendingSale: Sale }>(
          M_CREATE_PENDING_SALE,
          variables,
          { timeout: 8000, attempts: 1 },
        );
        if (!data?.createPendingSale) throw new Error('Pending sale creation returned no sale data');
        newSale = data.createPendingSale;
        isSynced = true;
        try {
          await removePosOperation(clientRef, queueStorage);
        } catch (error) {
          console.warn('[store] Held sale synced but its outbox record could not be removed; idempotent retry will reconcile it:', error);
        }
        delete held[clientRef];
        await saveKV('held_sales', held);
        console.log('[store] ✅ Pending sale created!', { id: newSale.id, total: newSale.totalAmount });
      } catch (err: any) {
        const { isNetworkishError } = await import('./tauri-sync');
        if (isNetworkishError(err) || !isApiReachable()) {
          console.warn('[store] Network error detected — held sale remains queued for automatic sync:', err?.message);
        } else {
          try {
            await removePosOperation(clientRef, queueStorage);
          } catch (cleanupError) {
            console.error('[store] Could not remove rejected held sale from the outbox:', cleanupError);
          }
          delete held[clientRef];
          await saveKV('held_sales', held);
          throw err;
        }
      }
    }

    newSale._isSynced = isSynced;
    newSale._syncStatus = isSynced ? 'SYNCED' : 'PENDING';

    if (!isSynced && isApiReachable()) {
      manualSync().catch(err => console.warn('[store] Held sale sync failed:', err));
    }

    setSales(prev => [newSale!, ...prev]);

    if (isSynced) {
      setTimeout(() => {
        refetchSales().catch(() => { });
      }, 500);
    }

    return newSale;
  }, [me, refetchSales, resolveTransactionBranchId]);

  const completePendingSale = useCallback(async (args: {
    saleId: string;
    sale?: Sale;
    paymentMethod: string;
    amountPaid: number;
    cashAmount?: number;
    momoAmount?: number;
  }): Promise<Sale> => {
    if (!me) throw new Error('Not authenticated');

    // ── Locally-held sale (held-<clientRef>) — never hit the server yet ──────
    if (args.saleId.startsWith('held-')) {
      const clientRef = args.saleId.slice(5);

      // Only treat a real server ID as synced; the local held placeholder also
      // carries this clientRef while it is still waiting in the outbox.
      const synced = sales.find(s =>
        s.clientRef === clientRef && s.status === 'PENDING' && !s.id.startsWith('held-')
      );
      if (synced) {
        args = { ...args, saleId: synced.id };
      } else {
        const held = ((await getKV('held_sales').catch(() => null)) || {}) as Record<string, any>;
        const heldSale: Sale | undefined = held[clientRef]?.sale ?? sales.find(s => s.id === args.saleId);

        if (!heldSale) {
          await refetchSales().catch(() => { });
          throw new Error('Held sale not found locally — it may already be synced. Please retry from the refreshed list.');
        }

        // Convert to a completed sale through the normal (offline-capable) path
        const cartItems = heldSale.items.map(it => ({
          product: { ...it.product, sellingPrice: it.unitPrice } as Product,
          quantity: it.quantity,
        }));
        const completed = await createSale({
          items: cartItems,
          branchId: heldSale.branchId,
          branchName: heldSale.branchName || args.sale?.branchName,
          clientRef,
          paymentMethod: args.paymentMethod,
          amountPaid: args.amountPaid,
          cashAmount: args.cashAmount,
          momoAmount: args.momoAmount,
          customerId: heldSale.customerId,
          customerName: heldSale.customerName,
          customerPhone: heldSale.customerPhone,
          customerEmail: heldSale.customerEmail,
        });
        delete held[clientRef];
        await saveKV('held_sales', held);
        setSales(prev => prev.filter(s => s.id !== args.saleId));
        return completed;
      }
    }

    const sourceSale = args.sale ?? sales.find(sale => sale.id === args.saleId);
    if (!sourceSale) {
      throw new Error('Pending sale details are unavailable locally. Refresh the pending-sales list before completing it.');
    }
    const saleBranchId = sourceSale.branchId || me.branchId;
    if (!saleBranchId) throw new Error('Select a branch before completing this sale.');

    const variables = {
      saleId: args.saleId,
      userId: me.id,
      branchId: saleBranchId,
      paymentMethod: args.paymentMethod.toUpperCase(),
      amountPaid: args.amountPaid,
      cashAmount: args.cashAmount,
      momoAmount: args.momoAmount,
    };

    const completionQueueId = `complete-${args.saleId}`;
    const completionRecord: PendingSale = {
      id: completionQueueId,
      items: sourceSale.items.map(item => ({
        productId: item.product.id,
        name: item.product.name,
        qty: item.quantity,
        price: item.unitPrice,
      })),
      total: sourceSale.totalAmount,
      payment_method: variables.paymentMethod,
      cashier_name: sourceSale.user?.name || me.name || 'Unknown',
      cashier_id: me.id,
      branch_name: sourceSale.branchName || 'Unknown',
      branch_id: sourceSale.branchId,
      customerName: sourceSale.customerName,
      customerPhone: sourceSale.customerPhone,
      timestamp: Date.now(),
    };
    const conn = getConnectivity();
    const online = conn === 'ONLINE' || (conn === 'PROBING' && navigator.onLine !== false);
    const queueStorage = await persistPosOperation(
      completionQueueId,
      variables,
      completionRecord,
      M_COMPLETE_PENDING_SALE,
      [saleBranchId],
      !online,
    );

    const offlineCompletedSale: Sale = {
      ...sourceSale,
      status: 'COMPLETED',
      paymentMethod: variables.paymentMethod,
      amountPaid: variables.amountPaid,
      cashAmount: variables.cashAmount,
      momoAmount: variables.momoAmount,
      change: variables.amountPaid - sourceSale.totalAmount,
      _syncOwnerId: me.id,
      _isSynced: false,
      _syncStatus: 'PENDING',
    };
    const offlineSales = ((await getKV(OFFLINE_SALES_KEY)) || {}) as Record<string, Sale>;
    const offlineSaleKey = offlineCompletedSale.clientRef || offlineCompletedSale.id;
    offlineSales[offlineSaleKey] = offlineCompletedSale;
    await saveKV(OFFLINE_SALES_KEY, offlineSales);

    let completedSale = offlineCompletedSale;
    let isSynced = false;
    if (online) {
      try {
        console.log('[store] 📤 Sending completePendingSale mutation...', variables);
        const data = await gql<{ completePendingSale: Sale }>(
          M_COMPLETE_PENDING_SALE,
          variables,
          { timeout: 8000, attempts: 1 },
        );
        if (!data?.completePendingSale) throw new Error('Pending-sale completion returned no sale data');
        completedSale = { ...data.completePendingSale, branchId: sourceSale.branchId };
        isSynced = true;
        try {
          await removePosOperation(completionQueueId, queueStorage);
        } catch (error) {
          console.warn('[store] Completion synced but its outbox record could not be removed; retry will reconcile it:', error);
        }
        delete offlineSales[offlineSaleKey];
        await saveKV(OFFLINE_SALES_KEY, offlineSales);
      } catch (error: any) {
        const { isNetworkishError } = await import('./tauri-sync');
        if (isNetworkishError(error) || !isApiReachable()) {
          console.warn('[store] Network error detected — pending-sale completion remains queued:', error?.message);
        } else {
          try {
            await removePosOperation(completionQueueId, queueStorage);
          } catch (cleanupError) {
            console.error('[store] Could not remove rejected completion from the outbox:', cleanupError);
          }
          delete offlineSales[offlineSaleKey];
          await saveKV(OFFLINE_SALES_KEY, offlineSales);
          throw error;
        }
      }
    }

    completedSale._isSynced = isSynced;
    completedSale._syncStatus = isSynced ? 'SYNCED' : 'PENDING';
    setSales(prev => prev.some(s => s.id === completedSale.id)
      ? prev.map(s => s.id === completedSale.id ? completedSale : s)
      : [completedSale, ...prev]);

    if (!isSynced && isApiReachable()) {
      manualSync().catch(error => console.warn('[store] Pending-sale completion sync failed:', error));
    }
    if (isSynced) {
      setTimeout(() => {
        refetchSales(sourceSale.branchId).catch(() => { });
        refetchProducts(sourceSale.branchId).catch(() => { });
        refetchLedger(sourceSale.branchId).catch(() => { });
      }, 500);
    }

    return completedSale;
  }, [me, sales, createSale, refetchSales, refetchProducts, refetchLedger]);

  const cancelPendingSale = useCallback(async (saleId: string): Promise<boolean> => {
    if (!me) throw new Error('Not authenticated');

    // Locally-held sale — just drop the queued op + local record, no server call
    if (saleId.startsWith('held-')) {
      const clientRef = saleId.slice(5);
      if (isTauri()) {
        await nativeRemoveFromQueue(clientRef);
      } else {
        await deletePendingSale(clientRef);
      }
      const held = ((await getKV('held_sales').catch(() => null)) || {}) as Record<string, any>;
      delete held[clientRef];
      await saveKV('held_sales', held).catch(() => { });
      setSales(prev => prev.filter(s => s.id !== saleId));
      return true;
    }

    await gql<{ cancelPendingSale: boolean }>(M_CANCEL_PENDING_SALE, { saleId });

    setSales(prev => prev.filter(s => s.id !== saleId));

    setTimeout(() => {
      refetchSales().catch(() => { });
    }, 500);

    return true;
  }, [me, refetchSales]);

  const closeTerminal = useCallback(async (physicalCash?: number, digitalPayments?: number, notes?: string): Promise<TerminalReport> => {
    if (!me) throw new Error('Not authenticated');
    const variables = { userId: me.id, physicalCash, digitalPayments, notes };
    try {
      const data = await gql<{ closeTerminal: TerminalReport }>(M_CLOSE_TERMINAL, variables);
      return data.closeTerminal;
    } catch (err: any) {
      const { isNetworkishError, enqueueOfflineOp } = await import('./tauri-sync');
      if (!isNetworkishError(err)) throw err;

      // Queue the real reconciliation — the server dedupes on pharmacist+branch
      // +day, so retries and the auto-submit job can't double-create it.
      const clientRef = `eod-${crypto.randomUUID()}`;
      await enqueueOfflineOp({
        clientRef,
        mutation: M_CLOSE_TERMINAL,
        variables,
        flat: {
          items: [],
          total: 0,
          cashier_name: me.name || 'Unknown',
          cashier_id: me.id,
          branch_name: me.branch?.name || (typeof me.branch === 'string' ? me.branch : 'Unknown'),
          branch_id: me.branchId,
        },
      });

      // Local report for immediate display — computed from cached sales so the
      // cashier sees real numbers, flagged as queued for sync.
      const today = new Date().toISOString().split('T')[0];
      const myToday = sales.filter(s =>
        new Date(s.createdAt).toISOString().split('T')[0] === today &&
        (s.user?.id === me.id || (s as any).cashierId === me.id)
      );
      const sum = (pred: (s: Sale) => boolean) =>
        myToday.filter(pred).reduce((acc, s) => acc + Number(s.totalAmount), 0);
      const isCash = (s: Sale) => s.paymentMethod === 'CASH';
      const isMomo = (s: Sale) => s.paymentMethod === 'MOMO';
      const isCard = (s: Sale) => s.paymentMethod === 'CARD';
      const report: TerminalReport & { status?: string; _isSynced?: boolean; _syncStatus?: string } = {
        cashierName: me.name || 'Unknown',
        branchName: me.branch?.name || (typeof me.branch === 'string' ? me.branch : 'Unknown'),
        totalSales: myToday.reduce((acc, s) => acc + Number(s.totalAmount), 0),
        cashSales: sum(isCash),
        momoSales: sum(isMomo),
        cardSales: sum(isCard),
        nhisSales: sum(s => s.paymentMethod === 'NHIS'),
        creditSales: sum(s => s.paymentMethod === 'CREDIT'),
        transactionCount: myToday.length,
        closingTime: new Date().toISOString(),
        status: 'PENDING',
        _isSynced: false,
        _syncStatus: 'PENDING',
      };
      return report;
    }
  }, [me, sales]);

  const inviteStaff = useCallback(async (args: {
    email: string; name: string; role: string; branchId: string;
  }): Promise<boolean> => {
    const data = await gql<{ inviteStaff: boolean }>(M_INVITE_STAFF, args);
    const result = data.inviteStaff;
    if (result) {
      await refetchStaff();
    }
    return result;
  }, [refetchStaff]);

  const createStaffAccount = useCallback(async (args: {
    email: string; password: string; name: string; role: string; branchId: string; position?: string;
  }): Promise<string> => {
    const data = await gql<{ createStaffAccount: string }>(M_CREATE_STAFF_ACCOUNT, args);
    const result = data.createStaffAccount;
    if (result) {
      await refetchStaff();
    }
    return result;
  }, [refetchStaff]);

  const updateStaffProfile = useCallback(async (args: {
    userId: string; name?: string; email?: string; phone?: string; role?: string; branchId?: string; position?: string; isActive?: boolean;
  }): Promise<StaffMember> => {
    const data = await gql<{ updateStaffProfile: StaffMember }>(M_UPDATE_STAFF_PROFILE, args);
    const updated = data.updateStaffProfile;
    setStaff(prev => {
      const nextStaff = prev.map(s => s.id === updated.id ? { ...s, ...updated } : s);
      saveToCache('staff_cache', nextStaff).catch(err => console.warn('[store] failed to cache staff on update:', err));
      return nextStaff;
    });
    return updated;
  }, []);

  const updateDutyStatus = useCallback(async (userId: string, isOnDuty: boolean) => {
    await gql(M_UPDATE_DUTY_STATUS, { userId, isOnDuty });
    setStaff(prev => prev.map(s => s.id === userId ? { ...s, isOnDuty } : s));
    setMe(prev => prev && prev.id === userId ? { ...prev, isOnDuty } : prev);
  }, []);

  const deleteStaffFn = useCallback(async (userId: string): Promise<boolean> => {
    const data = await gql<{ deleteStaff: boolean }>(M_DELETE_STAFF, { userId });
    const result = data.deleteStaff;
    if (result) {
      setStaff(prev => prev.filter(s => s.id !== userId));
    }
    return result;
  }, []);

  const generateTempPassword = useCallback(async (userId: string): Promise<string> => {
    const data = await gql<{ generateTempPassword: string }>(M_GENERATE_TEMP_PASSWORD, { userId });
    return data.generateTempPassword;
  }, []);

  const updateProductPrices = useCallback(async (
    productId: string, costPrice: number, sellingPrice: number
  ): Promise<Product> => {
    const data = await gql<{ updateProductPrices: Product }>(
      M_UPDATE_PRODUCT_PRICES, { productId, costPrice, sellingPrice }
    );
    const updated = data.updateProductPrices;
    setProducts(prev => prev.map(p => p.id === productId ? { ...p, ...updated } : p));
    return updated;
  }, []);

  const bulkUpdateProductPrices = useCallback(async (
    updates: Array<{ productId: string; costPrice: number; sellingPrice: number }>
  ): Promise<Product[]> => {
    const applyLocally = () => setProducts(prev => prev.map(p => {
      const u = updates.find(u => u.productId === p.id);
      return u ? { ...p, costPrice: u.costPrice, sellingPrice: u.sellingPrice } : p;
    }));

    try {
      const data = await gql<{ bulkUpdateProductPrices: Product[] }>(
        M_BULK_UPDATE_PRODUCT_PRICES, { updates: JSON.stringify(updates) }
      );
      const updated = data.bulkUpdateProductPrices;
      setProducts(prev => prev.map(p => {
        const u = updated.find(u => u.id === p.id);
        return u ? { ...p, ...u } : p;
      }));
      await Promise.all([refetchProducts(), refetchPurchases(), refetchInvoices(), refetchLedger()]);
      return updated;
    } catch (err: any) {
      // Offline → queue the op. Absolute price sets are idempotent — a retry
      // applies the same values, so no clientRef dedupe is needed.
      const { isNetworkishError, enqueueOfflineOp } = await import('./tauri-sync');
      if (!isNetworkishError(err)) throw err;
      const clientRef = crypto.randomUUID();
      await enqueueOfflineOp({
        clientRef,
        mutation: M_BULK_UPDATE_PRODUCT_PRICES,
        variables: { updates: JSON.stringify(updates) },
        flat: {
          items: updates.map(u => ({ productId: u.productId, name: products.find(p => p.id === u.productId)?.name || u.productId, qty: 1, price: u.sellingPrice })),
          total: 0,
          cashier_name: me?.name || 'Unknown',
          cashier_id: me?.id,
          branch_name: `Price Update (${updates.length})`,
          branch_id: me?.branchId,
        },
      });
      applyLocally();
      try {
        const cached = await getFromCache('products_cache');
        if (cached.length) {
          await saveToCache('products_cache', cached.map((p: any) => {
            const u = updates.find(u => u.productId === p.id);
            return u ? { ...p, costPrice: u.costPrice, sellingPrice: u.sellingPrice } : p;
          }));
        }
      } catch { /* best-effort */ }
      return updates.map(u => products.find(p => p.id === u.productId)).filter(Boolean) as Product[];
    }
  }, [me, products, refetchProducts, refetchPurchases, refetchInvoices, refetchLedger]);

  const updateProductSupplier = useCallback(async (productId: string, supplierId: string) => {
    try {
      await gql(M_UPDATE_PRODUCT_SUPPLIER, { productId, supplierId });
      await refetchProducts();
    } catch (err: any) {
      setError(err.message || 'Failed to update supplier');
      throw err;
    }
  }, [refetchProducts]);

  const bulkUpdateProductSupplier = useCallback(async (productIds: string[], supplierId: string) => {
    try {
      await gql(M_BULK_UPDATE_PRODUCT_SUPPLIER, { productIds, supplierId });
      await refetchProducts();
    } catch (err: any) {
      setError(err.message || 'Failed to bulk update supplier');
      throw err;
    }
  }, [refetchProducts]);

  const createCustomer = useCallback(async (args: {
    name: string; email?: string; phone?: string; address?: string;
  }): Promise<Customer> => {
    const data = await gql<{ createCustomer: Customer }>(M_CREATE_CUSTOMER, args);
    const newCustomer = data.createCustomer;
    setCustomers(prev => [newCustomer, ...prev]);
    return newCustomer;
  }, []);

  const updateCustomer = useCallback(async (args: {
    id: string; name?: string; email?: string; phone?: string; address?: string;
  }): Promise<Customer> => {
    const data = await gql<{ updateCustomer: Customer }>(M_UPDATE_CUSTOMER, args);
    const updated = data.updateCustomer;
    setCustomers(prev => prev.map(c => c.id === updated.id ? { ...c, ...updated } : c));
    return updated;
  }, []);


  const requestRefund = useCallback(async (saleId: string, reason: string) => {
    try {
      await gql(M_REQUEST_REFUND, { saleId, reason });
      await refetchRefundRequests();
    } catch (err: any) {
      setError(err.message || 'Failed to request refund');
      throw err;
    }
  }, [refetchRefundRequests]);

  const approveRefund = useCallback(async (requestId: string) => {
    try {
      const request = refundRequests.find(item => item.id === requestId);
      await gql(M_APPROVE_REFUND, { requestId, branchId: request?.sale?.branchId });
      await Promise.all([refetchRefundRequests(), refetchSales(), refetchProducts()]);
    } catch (err: any) {
      setError(err.message || 'Failed to approve refund');
      throw err;
    }
  }, [refundRequests, refetchRefundRequests, refetchSales, refetchProducts]);

  const rejectRefund = useCallback(async (requestId: string) => {
    try {
      await gql(M_REJECT_REFUND, { requestId });
      await refetchRefundRequests();
    } catch (err: any) {
      setError(err.message || 'Failed to reject refund');
      throw err;
    }
  }, [refetchRefundRequests]);

  const createProduct = useCallback(async (args: {
    name: string; genericName?: string; brand?: string; category: string;
    costPrice: number; sellingPrice: number; stockQuantity: number;
    supplierId?: string; strength?: string; dosageForm?: string;
    barcode?: string; nafdacNo?: string; requiresRx?: boolean; isControlled?: boolean;
    imageUrl?: string;
    expiryDate?: string;
    branchId?: string;
  }, options?: { queueOffline?: boolean }): Promise<Product> => {
    const clientRef = crypto.randomUUID();
    const variables = { ...args };

    try {
      const data = await gql<{ createProduct: Product }>(M_CREATE_PRODUCT, variables);
      const newProduct = data.createProduct;
      setProducts(prev => [newProduct, ...prev]);
      if (args.stockQuantity > 0) {
        const supplier = suppliers.find(s => s.id === args.supplierId);
        setStockMovements(prev => [{
          id: `mv-${Date.now()}`,
          productId: newProduct.id,
          productName: newProduct.name,
          type: 'in' as const,
          quantity: args.stockQuantity,
          reason: 'Initial stock on product creation',
          user: me?.name,
          date: new Date().toISOString(),
          branchId: args.branchId || me?.branchId,
          branchName: me?.branch?.name || (typeof me?.branch === 'string' ? me.branch : ''),
          supplierId: args.supplierId,
          supplierName: supplier?.name,
        }, ...prev].slice(0, 200));
      }
      return newProduct;
    } catch (err: any) {
      if (options?.queueOffline === false) throw err;
      const { isNetworkishError, enqueueOfflineOp } = await import('./tauri-sync');
      if (!isNetworkishError(err)) throw err;

      const optimistic: Product = {
        id: clientRef,
        name: args.name,
        genericName: args.genericName,
        brand: args.brand,
        category: args.category,
        costPrice: args.costPrice,
        sellingPrice: args.sellingPrice,
        stockQuantity: args.stockQuantity,
        supplierId: args.supplierId,
        branchId: args.branchId || me?.branchId,
        strength: args.strength,
        dosageForm: args.dosageForm,
        barcode: args.barcode,
        nafdacNo: args.nafdacNo,
        requiresRx: args.requiresRx,
        isControlled: args.isControlled,
        imageUrl: args.imageUrl,
      };

      setProducts(prev => [optimistic, ...prev]);
      await enqueueOfflineOp({
        clientRef,
        mutation: M_CREATE_PRODUCT,
        variables,
        flat: {
          items: [{ productId: clientRef, name: args.name, qty: args.stockQuantity, price: args.sellingPrice }],
          total: 0,
          cashier_name: me?.name || 'Unknown',
          cashier_id: me?.id,
          branch_name: 'Product Create',
          branch_id: args.branchId || me?.branchId,
        },
      });
      return optimistic;
    }
  }, [me, suppliers]);

  const deleteProduct = useCallback(async (productId: string): Promise<void> => {
    await gql(M_DELETE_PRODUCT, { productId });
    setProducts(prev => prev.filter(p => p.id !== productId));
    // Refetch all related data that may have been affected
    await Promise.all([
      refetchSales().catch(() => {}),
      refetchPurchases().catch(() => {}),
      refetchPrescriptions().catch(() => {}),
    ]);
  }, [refetchSales, refetchPurchases, refetchPrescriptions]);

  const updateProductFull = useCallback(async (productData: any): Promise<Product> => {
    const data = await gql<{ updateProduct: Product }>(M_UPDATE_PRODUCT, productData);
    const updated = data.updateProduct;
    setProducts(prev => prev.map(p => p.id === updated.id ? { ...p, ...updated } : p));
    return updated;
  }, [me?.branchId]);

  const adjustProductStock = useCallback(async (productId: string, quantity: number, reason: string): Promise<void> => {
    const clientRef = crypto.randomUUID();
    const branchId = products.find(product => product.id === productId)?.branchId || me?.branchId;
    const variables = { productId, quantity, reason, clientRef, branchId };

    try {
      const data = await gql<{ updateProductStock: Product }>(M_UPDATE_PRODUCT_STOCK, variables);
      const updated = data.updateProductStock;
      setProducts(prev => prev.map(p => p.id === productId ? { ...p, stockQuantity: updated.stockQuantity } : p));
    } catch (err: any) {
      // Offline → queue the delta; server dedupes retries on clientRef so the
      // adjustment can't double-apply.
      const { isNetworkishError, enqueueOfflineOp } = await import('./tauri-sync');
      if (!isNetworkishError(err)) throw err;
      await enqueueOfflineOp({
        clientRef,
        mutation: M_UPDATE_PRODUCT_STOCK,
        variables,
        branchIds: branchId ? [branchId] : [],
        flat: {
          items: [{ productId, name: products.find(p => p.id === productId)?.name || productId, qty: Math.abs(quantity), price: 0 }],
          total: 0,
          cashier_name: me?.name || 'Unknown',
          cashier_id: me?.id,
          branch_name: `Stock Adjust: ${reason}`,
          branch_id: me?.branchId,
        },
      });
      // Optimistic local apply so the UI reflects the adjustment immediately
      setProducts(prev => prev.map(p => p.id === productId ? { ...p, stockQuantity: Math.max(0, p.stockQuantity + quantity) } : p));
      try {
        const cached = await getFromCache('products_cache');
        if (cached.length) {
          await saveToCache('products_cache', cached.map((p: any) =>
            p.id === productId ? { ...p, stockQuantity: Math.max(0, (p.stockQuantity ?? 0) + quantity) } : p
          ));
        }
      } catch { /* cache update best-effort */ }
    }
    const product = products.find(p => p.id === productId);
    const supplier = suppliers.find(s => s.id === product?.supplierId);
    setStockMovements(prev => [{
      id: `mv-${Date.now()}`,
      productId,
      productName: product?.name || productId,
      type: (quantity >= 0 ? 'in' : 'out') as 'in' | 'out',
      quantity: Math.abs(quantity),
      reason,
      user: me?.name,
      date: new Date().toISOString(),
      branchId: me?.branchId,
      branchName: me?.branch?.name || (typeof me?.branch === 'string' ? me.branch : ''),
      supplierId: product?.supplierId,
      supplierName: supplier?.name,
    }, ...prev].slice(0, 200));
  }, [me, products, suppliers]);

  const createSupplier = useCallback(async (args: {
    name: string; contact?: string; phone?: string; email?: string;
    address?: string; tin?: string; categories?: string[]; paymentTerms?: string;
  }, options?: { queueOffline?: boolean }): Promise<Supplier> => {
    const clientRef = crypto.randomUUID();
    const variables = { input: args };

    try {
      const data = await gql<{ createSupplier: Supplier }>(M_CREATE_SUPPLIER, variables);
      const newSupplier = data.createSupplier;
      setSuppliers(prev => [newSupplier, ...prev]);
      return newSupplier;
    } catch (err: any) {
      if (options?.queueOffline === false) throw err;
      const { isNetworkishError, enqueueOfflineOp } = await import('./tauri-sync');
      if (!isNetworkishError(err)) throw err;

      const optimistic: Supplier = {
        id: clientRef,
        name: args.name,
        contact: args.contact,
        phone: args.phone,
        email: args.email,
        address: args.address,
        tin: args.tin,
        categories: args.categories ?? [],
      };

      setSuppliers(prev => [optimistic, ...prev]);
      await enqueueOfflineOp({
        clientRef,
        mutation: M_CREATE_SUPPLIER,
        variables,
        flat: {
          items: [{ productId: clientRef, name: args.name, qty: 1, price: 0 }],
          total: 0,
          cashier_name: me?.name || 'Unknown',
          cashier_id: me?.id,
          branch_name: 'Supplier Create',
          branch_id: me?.branchId,
        },
      });
      return optimistic;
    }
  }, [me]);

  const updateSupplier = useCallback(async (args: {
    id: string; name?: string; contact?: string; phone?: string;
    email?: string; address?: string; tin?: string; categories?: string[]; paymentTerms?: string;
  }): Promise<Supplier> => {
    const { id, ...rest } = args;
    const data = await gql<{ updateSupplier: Supplier }>(M_UPDATE_SUPPLIER, { id, input: rest });
    const updated = data.updateSupplier;
    setSuppliers(prev => prev.map(s => s.id === updated.id ? { ...s, ...updated } : s));
    return updated;
  }, []);

  const deleteSupplier = useCallback(async (id: string): Promise<void> => {
    await gql(M_DELETE_SUPPLIER, { id });
    setSuppliers(prev => prev.filter(s => s.id !== id));
  }, []);

  const recordSupplierPayment = useCallback(async (invoiceId: string, amount: number, method: string, reference?: string, notes?: string): Promise<Invoice> => {
    const clientRef = crypto.randomUUID();
    const variables = { invoiceId, amount, method, reference, notes };

    try {
      const data = await gql<{ recordSupplierPayment: Invoice }>(M_RECORD_SUPPLIER_PAYMENT, variables);
      const updatedInvoice = data.recordSupplierPayment;
      setInvoices(prev => prev.map(inv => inv.id === invoiceId ? { ...inv, ...updatedInvoice } : inv));
      refetchLedger();
      return updatedInvoice;
    } catch (err: any) {
      const { isNetworkishError, enqueueOfflineOp } = await import('./tauri-sync');
      if (!isNetworkishError(err)) throw err;

      const current = invoices.find(inv => inv.id === invoiceId) ?? {
        id: invoiceId,
        invoiceNo: 'PENDING',
        supplierId: '',
        type: 'SUPPLIER_PAYMENT',
        issueDate: new Date().toISOString(),
        subtotal: 0,
        vat: 0,
        total: 0,
        paidAmount: 0,
        balance: 0,
        paymentStatus: 'PENDING',
        createdAt: new Date().toISOString(),
      } as Invoice;

      const optimistic: Invoice = {
        ...current,
        id: invoiceId,
        total: current.total + amount,
        paidAmount: current.paidAmount + amount,
        balance: Math.max(0, (current.balance || 0) - amount),
        paymentStatus: 'PARTIAL',
        notes: notes ?? current.notes,
        createdAt: new Date().toISOString(),
      };

      setInvoices(prev => prev.map(inv => inv.id === invoiceId ? optimistic : inv));
      await enqueueOfflineOp({
        clientRef,
        mutation: M_RECORD_SUPPLIER_PAYMENT,
        variables,
        flat: {
          items: [{ productId: invoiceId, name: 'Supplier payment', qty: 1, price: amount }],
          total: 0,
          cashier_name: me?.name || 'Unknown',
          cashier_id: me?.id,
          branch_name: 'Supplier Payment',
          branch_id: me?.branchId,
        },
      });
      return optimistic;
    }
  }, [invoices, me, refetchLedger]);

  const submitExpense = useCallback(async (
    mutation: string,
    resultKey: 'createExpense' | 'requestExpense',
    args: { branchId?: string; categoryId: string; amount: number; description: string; date: string; attachments?: ExpenseAttachmentFiles },
  ): Promise<Expense> => {
    const branchId = args.branchId || me?.branchId;
    if (!branchId) throw new Error('Select a branch before submitting the expense.');
    const clientRef = crypto.randomUUID();
    const attachments = args.attachments ?? {};
    const queuedAttachments: Partial<Record<ExpenseAttachmentKind, QueuedExpenseAttachment>> = {};
    for (const [kind, file] of Object.entries(attachments) as [ExpenseAttachmentKind, File | undefined][]) {
      if (!file) continue;
      validateExpenseAttachment(file);
      queuedAttachments[kind] = { name: file.name, type: file.type, dataUrl: await fileToDataUrl(file) };
    }
    const variables: Record<string, any> = {
      amount: args.amount,
      branchId,
      categoryId: args.categoryId,
      clientRef,
      date: args.date,
      description: args.description,
    };

    try {
      for (const [kind, file] of Object.entries(attachments) as [ExpenseAttachmentKind, File | undefined][]) {
        if (file) variables[kind] = await uploadExpenseAttachment(kind, file, file.name, clientRef);
      }
      const data = await gql<Record<typeof resultKey, Expense>>(mutation, variables);
      const newExpense = data[resultKey];
      setExpenses(prev => [newExpense, ...prev]);
      refetchLedger();
      return newExpense;
    } catch (err: any) {
      const { isNetworkishError, enqueueOfflineOp } = await import('./tauri-sync');
      if (!isNetworkishError(err)) throw err;

      const optimistic: Expense = {
        id: clientRef,
        amount: args.amount,
        description: args.description,
        date: args.date,
        receiptUrl: queuedAttachments.receiptUrl?.dataUrl,
        invoiceUrl: queuedAttachments.invoiceUrl?.dataUrl,
        paymentReceiptUrl: queuedAttachments.paymentReceiptUrl?.dataUrl,
        status: 'PENDING',
        branchId,
        queued: true,
        createdAt: new Date().toISOString(),
      } as Expense;

      const queuedVariables = {
        ...variables,
        ...Object.fromEntries(Object.entries(queuedAttachments).map(([kind, attachment]) => [kind, undefined])),
        _offlineAttachments: queuedAttachments,
      };
      await enqueueOfflineOp({
        clientRef,
        mutation,
        variables: queuedVariables,
        flat: {
          items: [{ productId: clientRef, name: args.description, qty: 1, price: args.amount }],
          total: 0,
          cashier_name: me?.name || 'Unknown',
          cashier_id: me?.id,
          branch_name: 'Expense Create',
          branch_id: branchId,
        },
      });
      setExpenses(prev => [optimistic, ...prev]);
      return optimistic;
    }
  }, [me?.branchId, me?.id, me?.name, refetchLedger]);

  const createExpense = useCallback((args: {
    branchId?: string; categoryId: string; amount: number; description: string; date: string; attachments?: ExpenseAttachmentFiles;
  }) => submitExpense(M_CREATE_EXPENSE, 'createExpense', args), [submitExpense]);

  const requestExpense = useCallback((args: {
    branchId?: string; categoryId: string; amount: number; description: string; date: string; attachments?: ExpenseAttachmentFiles;
  }) => submitExpense(M_REQUEST_EXPENSE, 'requestExpense', args), [submitExpense]);

  const createBudget = useCallback(async (args: {
    branchId?: string;
    category: string;
    amount: number;
    period: 'MONTHLY' | 'QUARTERLY' | 'YEARLY';
    startDate: string;
    endDate: string;
    notes?: string;
  }): Promise<Budget> => {
    const branchId = args.branchId || me?.branchId;
    if (!branchId) throw new Error('No branch assigned');
    const data = await gql<{ createBudget: Budget }>(M_CREATE_BUDGET, { ...args, branchId });
    const newBudget = data.createBudget;
    setBudgets(prev => [newBudget, ...prev]);
    return newBudget;
  }, [me?.branchId]);

  const updateBudget = useCallback(async (id: string, args: {
    amount?: number;
    startDate?: string;
    endDate?: string;
    notes?: string;
    isActive?: boolean;
  }): Promise<Budget> => {
    const data = await gql<{ updateBudget: Budget }>(M_UPDATE_BUDGET, { id, ...args });
    const updated = data.updateBudget;
    setBudgets(prev => prev.map(b => b.id === id ? updated : b));
    return updated;
  }, []);

  const deleteBudget = useCallback(async (id: string): Promise<void> => {
    await gql(M_DELETE_BUDGET, { id });
    setBudgets(prev => prev.filter(b => b.id !== id));
  }, []);

  const deleteInvoice = useCallback(async (invoiceId: string): Promise<void> => {
    const branchId = invoices.find(invoice => invoice.id === invoiceId)?.branchId;
    await gql(M_DELETE_INVOICE, { invoiceId, branchId });
    setInvoices(prev => prev.filter(inv => inv.id !== invoiceId));
    await refetchProducts();
    await refetchPurchases();
    refetchLedger();
  }, [invoices, refetchProducts, refetchPurchases, refetchLedger]);

  const deleteSale = useCallback(async (saleId: string): Promise<boolean> => {
    try {
      console.log('[store] Attempting to delete sale:', saleId);
      const branchId = sales.find(sale => sale.id === saleId)?.branchId;
      const result = await gql<{ deleteSale: boolean }>(M_DELETE_SALE, { saleId, branchId });
      console.log('[store] Delete sale result:', result);
      if (result.deleteSale) {
        setSales(prev => prev.filter(s => s.id !== saleId));
        refetchProducts();
        refetchLedger();
        refetchSales();
        return true;
      }
      return false;
    } catch (error: any) {
      console.error('[store] Failed to delete sale:', error);
      console.error('[store] Error details:', error?.message, error?.response);
      return false;
    }
  }, [sales, refetchProducts, refetchLedger, refetchSales]);

  const getProductsBySupplier = useCallback(async (supplierId: string, branchId?: string): Promise<Product[]> => {
    const data = await gql<{ productsBySupplier: Product[] }>(
      Q_PRODUCTS_BY_SUPPLIER, { supplierId, branchId: branchId ?? undefined }
    );
    return data.productsBySupplier ?? [];
  }, []);

  return (
    <StoreContext.Provider value={{
      products, suppliers, sales, staff, customers, me,
      prescriptions, purchases, invoices, expenses, shiftReconciliations, expenseCategories, ledger,
      stockTransfers, loadingTransfers,
      loadingProducts, loadingSuppliers, loadingSales, loadingStaff, loadingCustomers,
      loadingPrescriptions, loadingPurchases, loadingInvoices, loadingExpenses, loadingShiftReconciliations, loadingExpenseCategories, loadingLedger,
      financialSummary, loadingFinancialSummary,
      budgets, loadingBudgets, budgetVsActual, loadingBudgetVsActual,
      error, syncStatus,
      lowStockProducts, todaySales, todayRevenue, todayTransactions,
      stockMovements,
      refetchProducts, refetchProductsPOS, refetchSuppliers, refetchSales, refetchStaff, refetchCustomers,
      refetchPrescriptions, refetchPurchases, refetchInvoices, refetchExpenses, refetchShiftReconciliations, refetchExpenseCategories, refetchLedger, refetchTransfers, createStockTransfer, refetchFinancialSummary, refetchBudgets, refetchBudgetVsActual, refetchAll,
      createSale, createPendingSale, completePendingSale, cancelPendingSale, closeTerminal, inviteStaff, createStaffAccount, updateStaffProfile, updateDutyStatus, deleteStaff: deleteStaffFn, generateTempPassword,
      updateProductPrices, bulkUpdateProductPrices, updateProductFull,
      updateProductSupplier,
      bulkUpdateProductSupplier,
      createCustomer, updateCustomer, getProductsBySupplier,
      refundRequests,
      refetchRefundRequests,
      requestRefund,
      approveRefund,
      rejectRefund,
      createProduct, deleteProduct, adjustProductStock,
      createSupplier, updateSupplier, deleteSupplier,
      recordSupplierPayment, deleteInvoice, deleteSale,
      createExpense, requestExpense, createBudget, updateBudget, deleteBudget,
    }}>
      {children}
    </StoreContext.Provider>
  );
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStore must be used inside <StoreProvider>');
  return ctx;
}

// Convenience hooks
export const useProducts = () => {
  const { products, loadingProducts, refetchProducts } = useStore();
  return { products, loading: loadingProducts, refetch: refetchProducts };
};

export const useSuppliers = () => {
  const { suppliers, loadingSuppliers } = useStore();
  return { suppliers, loading: loadingSuppliers };
};

export const useSales = () => {
  const { sales, loadingSales, refetchSales, todaySales, todayRevenue, todayTransactions } = useStore();
  return { sales, loading: loadingSales, refetch: refetchSales, todaySales, todayRevenue, todayTransactions };
};

export const useStaff = () => {
  const { staff, me, loadingStaff, refetchStaff } = useStore();
  return { staff, me, loading: loadingStaff, refetch: refetchStaff };
};

export const useCustomers = () => {
  const { customers, loadingCustomers, refetchCustomers } = useStore();
  return { customers, loading: loadingCustomers, refetch: refetchCustomers };
};
