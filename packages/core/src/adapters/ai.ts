/**
 * Adapter boundary for `@earendil-works/pi-ai` (`1.8.0`).
 *
 * All direct imports from `@earendil-works/pi-ai` in this repository are
 * restricted to `packages/core/src/adapters/`.
 *
 * Note: `@earendil-works/pi-ai`'s `Context` (model request payload) is aliased
 * as `AiContext` to avoid colliding with `@earendil-works/chord/context`'s
 * runtime `Context`.
 */

import {
  createModels,
  type ModelThinkingLevel,
  type MutableModels,
} from "@earendil-works/pi-ai";
import {
  fauxProvider,
  type FauxProviderHandle,
  type RegisterFauxProviderOptions,
} from "@earendil-works/pi-ai";

export {
  AI_TELEMETRY_SCHEMA,
  calculateCost,
  clampThinkingLevel,
  contentText,
  createFauxCore,
  createModels,
  createProvider,
  defaultProviderAuthContext,
  envApiKeyAuth,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getModelType,
  getSupportedThinkingLevels,
  getSystemMessageText,
  hasApi,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  isModelType,
  lazyOAuth,
  modelsAreEqual,
  ModelsError,
  PI_AI_VERSION,
  renderSystemMessageUpdate,
  uuidv7,
  type AnyModel,
  type Api,
  type ApiKeyAuth,
  type ApiKeyCredential,
  type ApiOptionsMap,
  type ApiStreamOptions,
  type AssistantImages,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type AuthCheck,
  type AuthContext,
  type AuthEvent,
  type AuthInteraction,
  type AuthOperationOptions,
  type AuthPrompt,
  type AuthResult,
  type AuthType,
  type BaseModel,
  type CacheRetention,
  type ClassifierAnswer,
  type ClassifierApi,
  type ClassifierContext,
  type ClassifierModel,
  type ClassifierOptions,
  type ClassifierResult,
  type ConstrainedSamplingConfig,
  type AnthropicMessagesCompat,
  type Context as AiContext,
  type CreateModelsOptions,
  type CreateProviderOptions,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type DeferredCancelOptions,
  type DeferredFetchOptions,
  type DeferredHandle,
  type FauxContentBlock,
  type FauxModelDefinition,
  type FauxProviderHandle,
  type FauxProviderRegistration,
  type FauxProviderState,
  type FauxResponseFactory,
  type FauxResponseStep,
  type FetchFunction,
  type GoogleCompat,
  type ImageApi,
  type ImageContent,
  type ImageModel,
  type ImagesContext,
  type ImagesOptions,
  type KnownApi,
  type KnownProvider,
  type LoginOptions,
  type Message,
  type Model,
  type ModelAuth,
  type ModelCost,
  type ModelInputLimits,
  type ModelInputModality,
  type Models,
  type ModelsApiStreamOptions,
  type ModelsErrorCode,
  type ModelsPublication,
  type ModelsRefreshOptions,
  type ModelsRefreshResult,
  type ModelsStore,
  type ModelsStoreEntry,
  type ModelsStoreOperationOptions,
  type ModelThinkingLevel,
  type ModelType,
  type ModelTypeMap,
  type MutableModels,
  type NestedToolCallRecord,
  type NestedToolCalls,
  type OAuthAuth,
  type OAuthCredential,
  type OAuthCredentials,
  type OpenAICompletionsCompat,
  type OpenAIResponsesCompat,
  type Provider,
  type ProviderAuth,
  type ProviderEnv,
  type ProviderHeaders,
  type ProviderId,
  type ProviderImages,
  type ProviderRequestOptions,
  type ProviderStreams,
  type RefreshModelsContext,
  type RegisterFauxProviderOptions,
  type SamplingParams,
  type SimpleStreamOptions,
  type StopReason,
  type StreamFunction,
  type StreamOptions,
  type SystemMessage,
  type TextContent,
  type ThinkingBudgets,
  type ThinkingContent,
  type ThinkingLevel,
  type ThinkingLevelMap,
  type Tool,
  type ToolCall,
  type ToolChoice,
  type ToolReference,
  type ToolResultMessage,
  type TranscriptContext,
  type Transport,
  type Usage,
  type UserMessage,
} from "@earendil-works/pi-ai";

export type { ClientIdentity } from "@earendil-works/pi-ai/utils/identity";

export {
  calculateContextTokens,
  estimateContextTokens,
  estimateMessageTokens,
  estimateTextAndImageContentTokens,
  estimateTextTokens,
  type ContextUsageEstimate,
} from "@earendil-works/pi-ai/utils/estimate";

export {
  createInitialSystemMessage,
  declarationsEqual,
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
  toToolDeclaration,
  withoutInitialSystemMessage,
} from "@earendil-works/pi-ai/utils/transcript";

export { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
export { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
export { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
export { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";

export { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
export { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
export { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
export { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
export { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
export { googleProvider } from "@earendil-works/pi-ai/providers/google";
export { googleVertexProvider } from "@earendil-works/pi-ai/providers/google-vertex";
export { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";

export const MODEL_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

/**
 * Paired `MutableModels` registry and `FauxProviderHandle` for deterministic
 * in-process and SQLite durability tests.
 */
export interface FauxModelsHarness {
  readonly models: MutableModels;
  readonly faux: FauxProviderHandle;
}

/**
 * Create a `MutableModels` instance pre-registered with a deterministic `fauxProvider`.
 */
export function createFauxModels(
  options?: RegisterFauxProviderOptions,
): FauxModelsHarness {
  const faux = fauxProvider(options);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, faux };
}
