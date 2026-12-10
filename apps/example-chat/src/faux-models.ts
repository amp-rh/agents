/**
 * Model access for the demos: the pi-ai faux provider, so they run without
 * an API key and answer from a script we control.
 *
 * The script is this process's memory, like installed extensions: a process
 * that reopens a storage re-registers it, the way it reinstalls extensions.
 * The scripted answer does not depend on the process, so a retried request
 * after a crash gets the same answer.
 */
import { createModels } from "@earendil-works/pi-ai/models";
import type { Models } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
    type FauxProviderHandle,
    type FauxResponseStep,
    type RegisterFauxProviderOptions,
} from "@earendil-works/pi-ai/providers/faux";

export { fauxAssistantMessage, fauxToolCall, type FauxResponseStep };

export const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;

export function createFauxModels(
    responses: FauxResponseStep[],
    options: RegisterFauxProviderOptions = {},
): { models: Models; faux: FauxProviderHandle } {
    const faux = fauxProvider(options);
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(responses);
    return { models, faux };
}
