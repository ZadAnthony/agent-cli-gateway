import { JobError, type JobLockRequest } from "./types.js";

const TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;

export function validateLockRequests(locks: readonly JobLockRequest[]): readonly JobLockRequest[] {
  const seen = new Set<string>();
  return locks.map(lock => {
    if (!(["provider", "cwd", "conversation"] as const).includes(lock.type) || !TOKEN.test(lock.key)) {
      throw new JobError("resource_busy", "invalid resource lock");
    }
    const identity = `${lock.type}:${lock.key}`;
    if (seen.has(identity)) throw new JobError("resource_busy", "duplicate resource lock");
    seen.add(identity);
    return { ...lock };
  });
}
