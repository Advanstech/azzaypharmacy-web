import { getKV, saveKV } from './offline';

const DEVICE_ID_KEY = 'azzay_offline_device_id';
const LEASE_PREFIX = 'branch_offline_lease:';
const LEASE_DURATION_MS = 12 * 60 * 60 * 1000;

export interface OfflineBranchLease {
  branchId: string;
  deviceId: string;
  token: string;
  expiresAt: string;
}

export interface OfflineLeaseMetadata {
  deviceId: string;
  tokens: Record<string, string>;
}

export function getOfflineDeviceId(): string {
  if (typeof localStorage === 'undefined') throw new Error('Offline leases require persistent local storage.');
  let deviceId = localStorage.getItem(DEVICE_ID_KEY);
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    localStorage.setItem(DEVICE_ID_KEY, deviceId);
  }
  return deviceId;
}

export async function getOfflineBranchLease(branchId: string): Promise<OfflineBranchLease | undefined> {
  return getKV(`${LEASE_PREFIX}${branchId}`) as Promise<OfflineBranchLease | undefined>;
}

export async function acquireOfflineBranchLease(branchId: string): Promise<OfflineBranchLease> {
  const deviceId = getOfflineDeviceId();
  const current = await getOfflineBranchLease(branchId);
  const query = `
    mutation AcquireBranchOfflineLease($branchId: String!, $deviceId: String!, $token: String) {
      acquireBranchOfflineLease(branchId: $branchId, deviceId: $deviceId, token: $token) {
        branchId deviceId token expiresAt
      }
    }
  `;
  const data = await import('./gql').then(({ gql }) =>
    gql<{ acquireBranchOfflineLease: OfflineBranchLease }>(query, {
      branchId,
      deviceId,
      token: current?.token,
    }, { attempts: 1, timeout: 8000 }),
  );
  const lease = data.acquireBranchOfflineLease;
  await saveKV(`${LEASE_PREFIX}${branchId}`, lease);
  return lease;
}

export async function requireOfflineLeaseMetadata(branchIds: string[]): Promise<OfflineLeaseMetadata> {
  const deviceId = getOfflineDeviceId();
  const tokens: Record<string, string> = {};
  const uniqueBranchIds = [...new Set(branchIds.filter(Boolean))];
  if (!uniqueBranchIds.length) throw new Error('Select a branch before creating offline stock changes.');

  for (const branchId of uniqueBranchIds) {
    const lease = await getOfflineBranchLease(branchId);
    if (
      !lease
      || lease.deviceId !== deviceId
      || !lease.token
      || new Date(lease.expiresAt).getTime() <= Date.now()
    ) {
      throw new Error(`This device does not hold a current offline lease for branch ${branchId}. Reconnect and acquire the branch lease before making offline stock changes.`);
    }
    tokens[branchId] = lease.token;
  }
  return { deviceId, tokens };
}

export async function attachOfflineLeaseMetadata<T extends Record<string, any>>(
  variables: T,
  branchIds: string[],
  required: boolean,
): Promise<T & { _offlineLease?: OfflineLeaseMetadata }> {
  const uniqueBranchIds = [...new Set(branchIds.filter(Boolean))];
  if (!uniqueBranchIds.length) return variables;
  try {
    const metadata = await requireOfflineLeaseMetadata(uniqueBranchIds);
    return { ...variables, _offlineLease: metadata };
  } catch (error) {
    if (required) throw error;
    return variables;
  }
}

export function getOfflineLeaseDurationMs(): number {
  return LEASE_DURATION_MS;
}
