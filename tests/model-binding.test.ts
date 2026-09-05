import { describe, expect, it } from "vitest";

import { bindModel, verifyActualModel } from "../src/providers/drivers/modelBinding.js";
import type { DriverDescriptor, ProviderDriver } from "../src/providers/drivers/types.js";

function driver(model: DriverDescriptor["model"]): Pick<ProviderDriver, "descriptor"> {
  return {
    descriptor: {
      provider: "claude",
      driverId: "claude.fixture",
      revision: "revision-1",
      driverMaturity: "stable",
      operations: [{ operationId: "claude.request", maturity: "stable", disposition: "exposed" }],
      supportedBuilds: [{
        platform: "darwin", architecture: "arm64", binarySha256: "binary-hash",
        adapterRevision: "adapter-revision", helpHash: "help-hash"
      }],
      model,
      persistenceSuppression: "verified",
      access: {
        provider: "claude", driverId: "claude.fixture",
        supports: {
          workspaceScope: ["workspace"], ambientConfig: ["minimal"], memory: ["disabled"],
          sandboxStrength: ["provider_policy"], providerLocalPersistence: "supported",
          providerServiceNoRetention: false, networkDenial: [], networkEnforcement: {},
          toolPolicy: "provider_policy", knownTools: [], writableRoots: "provider_policy"
        }
      },
      sessions: { callerSuppliedId: true, gatewayCreated: true, nativeIdCapture: true, fork: true },
      ephemeralCrashContainment: "unverified",
      evidence: { descriptorHash: "descriptor-hash", observedAt: "2026-07-13T00:00:00.000Z" }
    }
  };
}

describe("model binding", () => {
  it("rejects an exact model when actual-model verification is unavailable", () => {
    expect(() => bindModel(driver({ nativeFallbackControl: "suppressed", actualModelVerification: false }), {
      modelPolicy: "exact", requestedModel: "model-x"
    })).toThrow("model_binding_unverifiable");
  });

  it("rejects exact binding when provider-native fallback is not proven controlled", () => {
    expect(() => bindModel(driver({ nativeFallbackControl: "unknown", actualModelVerification: true }), {
      modelPolicy: "exact", requestedModel: "model-x"
    })).toThrow("model_binding_unverifiable");
  });

  it("keeps provider-default model selection advisory", () => {
    const unverified = driver({ nativeFallbackControl: "unknown", actualModelVerification: false });
    expect(bindModel(unverified, {
      modelPolicy: "provider_default"
    })).toEqual({
      modelPolicy: "provider_default",
      requestedModel: null,
      actualModel: "unknown"
    });
    expect(bindModel(unverified, {
      modelPolicy: "provider_default", actualModel: "unverified-claim"
    })).toEqual({
      modelPolicy: "provider_default", requestedModel: null, actualModel: "unknown"
    });
    expect(verifyActualModel(unverified, {
      modelPolicy: "provider_default", requestedModel: null, actualModel: "unknown"
    }, "unverified-claim")).toEqual({
      modelPolicy: "provider_default", requestedModel: null, actualModel: "unknown"
    });
    expect(bindModel(unverified, {
      modelPolicy: "provider_default", requestedModel: "native-model-preference"
    })).toEqual({
      modelPolicy: "provider_default", requestedModel: "native-model-preference", actualModel: "unknown"
    });
  });

  it("keeps exact binding explicit when a provider-default request names a model", () => {
    const verified = driver({ nativeFallbackControl: "verified_absent", actualModelVerification: true });
    expect(bindModel(verified, { modelPolicy: "provider_default", requestedModel: "model-x" })).toEqual({
      modelPolicy: "provider_default", requestedModel: "model-x", actualModel: "unknown"
    });
    expect(() => bindModel(verified, { modelPolicy: "exact" }))
      .toThrow("model_binding_unverifiable");
    expect(bindModel(verified, { modelPolicy: "exact", requestedModel: "model-x" })).toEqual({
      modelPolicy: "exact", requestedModel: "model-x", actualModel: "unknown"
    });
  });

  it("verifies the reported actual model and rejects missing or switched models", () => {
    const verified = driver({ nativeFallbackControl: "suppressed", actualModelVerification: true });
    const binding = bindModel(verified, { modelPolicy: "exact", requestedModel: "model-x" });
    expect(verifyActualModel(verified, binding, "model-x")).toEqual({ ...binding, actualModel: "model-x" });
    expect(() => verifyActualModel(verified, binding, undefined)).toThrow("model_binding_unverifiable");
    expect(() => verifyActualModel(verified, binding, "model-y")).toThrow("model_binding_unverifiable");

    const defaultBinding = bindModel(verified, { modelPolicy: "provider_default" });
    expect(verifyActualModel(verified, defaultBinding, undefined)).toEqual(defaultBinding);
    expect(verifyActualModel(verified, defaultBinding, "provider-model")).toEqual({
      ...defaultBinding, actualModel: "provider-model"
    });
    const preferredBinding = bindModel(verified, {
      modelPolicy: "provider_default", requestedModel: "native-model-preference"
    });
    expect(verifyActualModel(verified, preferredBinding, "provider-selected-model")).toEqual({
      ...preferredBinding, actualModel: "provider-selected-model"
    });
  });
});
