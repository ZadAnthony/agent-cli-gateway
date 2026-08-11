import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import {
  CURRENT_JOB_RUNTIME_REVISIONS,
  GATEWAY_PACKAGE_VERSION,
  WORKER_PACKAGE_VERSION
} from "../src/jobs/runtimeRevisions.js";

const packageMetadata = createRequire(import.meta.url)("../package.json") as { version: string };

describe("product version truth", () => {
  it("derives every current Gateway product version from package metadata", () => {
    expect(GATEWAY_PACKAGE_VERSION).toBe(packageMetadata.version);
    expect(WORKER_PACKAGE_VERSION).toBe(packageMetadata.version);
    expect(CURRENT_JOB_RUNTIME_REVISIONS).toMatchObject({
      gatewayPackageVersion: packageMetadata.version,
      workerPackageVersion: packageMetadata.version
    });
  });
});
