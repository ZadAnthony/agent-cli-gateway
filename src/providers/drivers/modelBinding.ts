import type { ModelPolicy } from "../../contracts/index.js";
import type { ProviderDriver } from "./types.js";
import { DriverRuntimeError } from "./types.js";

export interface ModelBindingInput {
  modelPolicy: ModelPolicy;
  requestedModel?: string;
  actualModel?: string;
}

export interface ModelBinding {
  modelPolicy: ModelPolicy;
  requestedModel: string | null;
  actualModel: string;
}

function concrete(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function unverifiable(message: string): never {
  throw new DriverRuntimeError("model_binding_unverifiable", message);
}

export function bindModel(driver: Pick<ProviderDriver, "descriptor">, input: ModelBindingInput): ModelBinding {
  const requestedModel = concrete(input.requestedModel);
  const actualModel = concrete(input.actualModel);
  if (input.modelPolicy === "provider_default") {
    return {
      modelPolicy: "provider_default",
      // A provider-default request may still pass a native model selection
      // flag. It is a preference, never an exact Gateway guarantee.
      requestedModel: requestedModel ?? null,
      actualModel: driver.descriptor.model.actualModelVerification ? actualModel ?? "unknown" : "unknown"
    };
  }
  if (!requestedModel) return unverifiable("exact policy requires a concrete requested model");
  if (driver.descriptor.model.nativeFallbackControl === "unknown") {
    return unverifiable("provider-native fallback is not proven suppressed or absent");
  }
  if (!driver.descriptor.model.actualModelVerification) {
    return unverifiable("the selected driver cannot verify the actual model");
  }
  if (actualModel && actualModel !== requestedModel) return unverifiable("the provider reported a different model");
  return { modelPolicy: "exact", requestedModel, actualModel: actualModel ?? "unknown" };
}

export function verifyActualModel(
  driver: Pick<ProviderDriver, "descriptor">,
  binding: ModelBinding,
  reportedActualModel: string | undefined
): ModelBinding {
  const actualModel = concrete(reportedActualModel);
  if (binding.modelPolicy === "provider_default") {
    return {
      ...binding,
      actualModel: driver.descriptor.model.actualModelVerification ? actualModel ?? "unknown" : "unknown"
    };
  }
  if (
    !driver.descriptor.model.actualModelVerification ||
    driver.descriptor.model.nativeFallbackControl === "unknown" ||
    !actualModel ||
    actualModel !== binding.requestedModel
  ) return unverifiable("the exact requested model was not verified in provider output");
  return { ...binding, actualModel };
}
