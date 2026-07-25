export interface Lease {
  name: string;
  owner: string;
  fence: number;
  expiresAtMs: number;
}

export interface LeaseTransaction {
  acquireLease(name: string, owner: string, ttlMs: number): Lease | undefined;
  renewLease(lease: Lease, ttlMs: number): Lease | undefined;
  releaseLease(lease: Lease): boolean;
}

export interface LeaseStore {
  transaction<T>(callback: (transaction: LeaseTransaction) => T): T;
}

export class LeaseRepository {
  constructor(private readonly store: LeaseStore) {}

  acquire(name: string, owner: string, ttlMs: number): Lease | undefined {
    return this.store.transaction(transaction => transaction.acquireLease(name, owner, ttlMs));
  }

  renew(lease: Lease, ttlMs: number): Lease | undefined {
    return this.store.transaction(transaction => transaction.renewLease(lease, ttlMs));
  }

  release(lease: Lease): boolean {
    return this.store.transaction(transaction => transaction.releaseLease(lease));
  }
}
