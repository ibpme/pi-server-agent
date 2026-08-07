import { ModelsError, type MutableModels } from "@earendil-works/pi-ai";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { DEFAULT_TOOL_CONCURRENCY, DEFAULT_TOOL_MAX_OUTPUT_BYTES, DEFAULT_TOOL_TIMEOUT_MS } from "./tools/safety.ts";
import type { AssistantsConfig, CreateServerOptions, ResolvedAssistant } from "./types.ts";

/** Thrown when an Assistant roster cannot be resolved against the registered catalogue. */
export class BootError extends Error {
  override readonly name = "BootError";
}

function parseModelReference(assistantName: string, reference: string): { providerAlias: string; modelId: string } {
  const separatorIndex = reference.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === reference.length - 1) {
    throw new BootError(
      `Assistant "${assistantName}" has an invalid Model reference "${reference}" — expected "provider-alias/model-id"`,
    );
  }
  return {
    providerAlias: reference.slice(0, separatorIndex),
    modelId: reference.slice(separatorIndex + 1),
  };
}

/**
 * `findEnvKeys` only reports env vars that are *already set* — it cannot name a missing one, so
 * it is only useful here for the unusual case where a candidate var is set but resolution still
 * failed. Otherwise fall back to the provider's own auth display name (e.g. "OpenAI API key"),
 * which every built-in provider sets to a human-actionable string.
 */
function authHint(models: MutableModels, providerAlias: string): string {
  const configuredButUnresolved = findEnvKeys(providerAlias);
  if (configuredButUnresolved?.length) {
    const verb = configuredButUnresolved.length > 1 ? "are" : "is";
    return `${configuredButUnresolved.join(", ")} ${verb} set but did not resolve — check the credential value`;
  }
  const provider = models.getProvider(providerAlias);
  const authName = provider?.auth.apiKey?.name ?? provider?.auth.oauth?.name;
  return authName ? `configure ${authName}` : `configure credentials for provider "${providerAlias}"`;
}

async function resolveAssistant(models: MutableModels, name: string, config: AssistantsConfig[string]): Promise<ResolvedAssistant> {
  const { providerAlias, modelId } = parseModelReference(name, config.model);
  const model = models.getModel(providerAlias, modelId);
  if (!model) {
    throw new BootError(
      `Assistant "${name}" names an unresolvable Model reference "${config.model}" — ` +
        `no model "${modelId}" is registered for provider "${providerAlias}"`,
    );
  }

  let auth;
  try {
    auth = await models.getAuth(model);
  } catch (error) {
    if (error instanceof ModelsError) {
      throw new BootError(`Assistant "${name}" uses model "${config.model}" but its credentials failed to resolve: ${error.message}`);
    }
    throw error;
  }
  if (!auth) {
    throw new BootError(`Assistant "${name}" uses model "${config.model}" but no credentials are configured — ${authHint(models, providerAlias)}`);
  }

  return {
    name,
    systemPrompt: config.systemPrompt,
    model,
    thinkingLevel: config.thinkingLevel ?? "off",
    tools: config.tools ?? [],
    toolSafety: {
      timeoutMs: config.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
      maxOutputBytes: config.toolMaxOutputBytes ?? DEFAULT_TOOL_MAX_OUTPUT_BYTES,
      concurrency: config.toolConcurrency ?? DEFAULT_TOOL_CONCURRENCY,
    },
    contextStrategy: config.contextStrategy ?? "error",
  };
}

export interface BootResult {
  models: MutableModels;
  assistants: ResolvedAssistant[];
}

/**
 * Registers providers (built-in catalogue plus any custom providers) and resolves every
 * Assistant's Model reference and credentials. Fails fast with an actionable `BootError`.
 */
export async function boot(options: CreateServerOptions): Promise<BootResult> {
  const models = builtinModels();

  const customProviders = options.providers ?? [];
  for (const provider of customProviders) {
    models.setProvider(provider);
  }
  if (customProviders.length > 0) {
    await models.refresh({ providers: customProviders.map((provider) => provider.id) });
  }

  const assistants: ResolvedAssistant[] = [];
  for (const [name, config] of Object.entries(options.assistants)) {
    assistants.push(await resolveAssistant(models, name, config));
  }

  return { models, assistants };
}
