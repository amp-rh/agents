/**
 * Model-agnostic model access for the durable server.
 *
 * Three layers, combinable:
 *
 * 1. **Built-in providers** — pi-ai's catalog (~45 providers, standard env
 *    auth): `--provider openai,anthropic` or `--provider all`.
 * 2. **Custom endpoints** — a small JSON config for OpenAI-compatible (and
 *    Anthropic) endpoints, key from an environment variable, so any gateway,
 *    proxy, or self-hosted deployment is supported without code:
 *
 *    ```json
 *    {
 *      "providers": {
 *        "my-gateway": {
 *          "baseUrl": "https://gateway.example.com/v1",
 *          "api": "openai-completions",
 *          "apiKeyEnv": "MY_GATEWAY_API_KEY",
 *          "models": [
 *            { "id": "glm-5-3", "contextWindow": 1048576, "maxTokens": 131072, "reasoning": true }
 *          ]
 *        }
 *      }
 *    }
 *    ```
 *
 * 3. **Faux** — a scripted in-process provider for tests and demos.
 *
 * The server's conversation model is still `--model provider/modelId`;
 * every registration above is lookup, nothing is called until a run starts.
 */
import { readFileSync } from "node:fs";
import type { Models, Provider, ProviderStreams } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { fauxProvider, type FauxProviderHandle } from "@earendil-works/pi-ai/providers/faux";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";

/** Custom endpoint APIs this build knows how to wire. */
const APIS: Record<string, () => ProviderStreams> = {
    "openai-completions": openAICompletionsApi,
    "openai-responses": openAIResponsesApi,
    "anthropic-messages": anthropicMessagesApi,
};

export interface ResolveServerModelsOptions {
    /** IDs of built-in pi-ai providers to register; "all" registers every one. */
    readonly providers?: readonly string[];
    /** Path to a custom-endpoints JSON config (see the header example). */
    readonly modelsConfig?: string;
    /** Register the scripted in-process faux provider. */
    readonly faux?: boolean;
}

export interface ResolvedServerModels {
    readonly models: Models;
    /** Present when faux was requested: script its responses (`setResponses`). */
    readonly faux: FauxProviderHandle | undefined;
}

/** A models collection per the options: built-ins, custom endpoints, faux. */
export function resolveServerModels(options: ResolveServerModelsOptions = {}): ResolvedServerModels {
    const models = createModels();
    let faux: FauxProviderHandle | undefined;

    if (options.faux) {
        faux = fauxProvider();
        models.setProvider(faux.provider as Provider);
    }

    const wanted = options.providers ?? [];
    const all = wanted.includes("all");
    for (const provider of builtinProviders()) {
        if (all || wanted.includes(provider.id)) models.setProvider(provider as Provider);
    }

    if (options.modelsConfig !== undefined) {
        for (const provider of providersFromConfig(readConfig(options.modelsConfig))) {
            models.setProvider(provider);
        }
    }

    return { models, faux };
}

function readConfig(path: string): Record<string, CustomProviderConfig> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
        throw new Error(
            `models config "${path}" is not readable JSON: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
        );
    }
    const providers = (parsed as { providers?: unknown }).providers;
    if (providers === undefined || typeof providers !== "object" || providers === null) {
        throw new Error(`models config "${path}" needs a "providers" object`);
    }
    return providers as Record<string, CustomProviderConfig>;
}

interface CustomProviderConfig {
    readonly baseUrl?: string;
    readonly api?: string;
    readonly apiKeyEnv?: string;
    readonly name?: string;
    readonly models?: readonly CustomModelConfig[];
}

interface CustomModelConfig {
    readonly id: string;
    readonly name?: string;
    readonly reasoning?: boolean;
    readonly contextWindow?: number;
    readonly maxTokens?: number;
    readonly input?: readonly ("text" | "image")[];
}

function providersFromConfig(entries: Record<string, CustomProviderConfig>): Provider[] {
    return Object.entries(entries).map(([id, entry]) => {
        const baseUrl = entry.baseUrl;
        if (baseUrl === undefined || baseUrl === "") throw new Error(`custom provider "${id}" needs a baseUrl`);
        const apiName = entry.api ?? "openai-completions";
        const factory = APIS[apiName];
        if (factory === undefined) throw new Error(`custom provider "${id}": api "${apiName}" is not supported (supported: ${Object.keys(APIS).join(", ")})`);
        const declared = entry.models ?? [];
        if (declared.length === 0) throw new Error(`custom provider "${id}" declares no models`);
        const apiKeyEnv =
            entry.apiKeyEnv ?? `${id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
        return createProvider({
            id,
            name: entry.name ?? id,
            baseUrl,
            auth: {
                apiKey: {
                    name: `${id} API key (${apiKeyEnv})`,
                    async resolve() {
                        const key = process.env[apiKeyEnv];
                        return key !== undefined && key !== ""
                            ? { auth: { apiKey: key }, source: apiKeyEnv }
                            : undefined;
                    },
                },
            },
            models: declared.map((model) => ({
                id: model.id,
                name: model.name ?? model.id,
                api: apiName,
                provider: id,
                baseUrl,
                input: [...(model.input ?? ["text"])],
                reasoning: model.reasoning ?? false,
                contextWindow: model.contextWindow ?? 128_000,
                maxTokens: model.maxTokens ?? 16_384,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            })),
            api: factory(),
        });
    });
}
