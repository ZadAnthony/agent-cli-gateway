import { createRequire } from "node:module";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { JobRepository } from "../src/jobs/repository.js";
import { SessionRepository } from "../src/sessions/repository.js";
import type { CreatePersistentSessionInput } from "../src/sessions/service.js";
import { StateStore } from "../src/state/store.js";
import { createFixtureDirectory } from "../src/state/testing.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const WORKSPACE = `sha256:${"a".repeat(64)}`;
const FINGERPRINT = `sha256:${"f".repeat(64)}`;

function session(overrides: Partial<CreatePersistentSessionInput> = {}): CreatePersistentSessionInput {
  return {
    provider: "claude",
    driverId: "claude.headless",
    nativeSessionId: "native-1",
    nativeIdentityVerified: true,
    workspaceIdentity: WORKSPACE,
    modelPolicy: "provider_default",
    requestedModel: null,
    actualModel: null,
    effort: null,
    access: "workspace_write",
    providerFingerprint: FINGERPRINT,
    origin: "known_native",
    ...overrides
  };
}

function publicJob(repository: JobRepository, suffix: string) {
  return repository.create({
    jobId: `job-${suffix}`,
    operationSpec: { version: 2, payloadId: `payload-${suffix}` },
    requestHash: `request-${suffix}`,
    payload: { fixture: suffix }
  });
}

describe("Task 11 important state and normalization regressions", () => {
  it("allows WAL readers during a writer and uses projected indexed session latest fields", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const firstStore = StateStore.open({ path });
    const secondStore = StateStore.open({ path, busyTimeoutMs: 20 });
    try {
      const jobs = new JobRepository(firstStore);
      publicJob(jobs, "wal-read");
      const firstSessions = new SessionRepository(firstStore);
      firstSessions.create(session({ gatewaySessionId: "projected-latest" }));
      const secondSessions = new SessionRepository(secondStore);

      firstStore.transaction(() => {
        expect(secondSessions.findLatest("claude", WORKSPACE)).toMatchObject({
          gatewaySessionId: "projected-latest"
        });
      });

      const database = new DatabaseSync(path);
      try {
        const columns = database.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
        expect(columns.map(column => column.name)).toEqual(expect.arrayContaining([
          "provider", "workspace_identity", "state", "last_used_at"
        ]));
        const indexes = database.prepare("PRAGMA index_list(sessions)").all() as Array<{ name: string }>;
        expect(indexes.map(index => index.name)).toContain("sessions_latest");
      } finally {
        database.close();
      }
    } finally {
      secondStore.close();
      firstStore.close();
    }
  });
});
