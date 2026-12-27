import protocol from '../../../ima-core/index.js';
import { createLocalRuntime, localProfileLocation } from '../../../ima-runtime/src/index.mjs';
import { hasServiceProfile, openServiceProfile } from '../../../ima-runtime/src/service-profile.mjs';
import { createServiceClient } from '../../../ima-runtime/src/service-client.mjs';
import { fail } from '../../../ima-runtime/src/errors.mjs';
import { parse, serviceQuestionSchema, serviceTaskSelectorSchema, serviceTaskReadSchema, serviceModelsSchema, conversationSchema } from '../app/contracts.mjs';
export { createAuthMaintenance } from '../../../ima-runtime/src/auth-maintenance.mjs';
export { createLocalApplication, VERSION } from '../app/index.mjs';
export { getRecordedAcceptance } from '../app/recorded-acceptance.mjs';
export { createLocalRuntime as openPersonalProfile };
export function createIMAClient(options = {}) {
  const location = localProfileLocation(options);
  if (!hasServiceProfile(location)) return createLocalRuntime(options).sdk;
  let opening, closed = false;
  const managed = async () => fail('service_managed');
  const client = () => {
    if (closed) fail('sdk_closed');
    opening ??= openServiceProfile(location, options.env).then(profile => {
      if (!profile) fail('service_profile_unavailable');
      return createServiceClient(profile);
    });
    return opening;
  };
  const inputFor = (schema, { signal, ...input } = {}) => ({ ...parse(schema, input), signal });
  return Object.freeze({
    async getModels(input) { return (await client()).getModels(inputFor(serviceModelsSchema, input)); },
    async ask(input, callbacks) { return (await client()).ask(inputFor(serviceQuestionSchema, input), callbacks); },
    async *streamAsk(input) { yield* (await client()).streamAsk(inputFor(serviceQuestionSchema, input)); },
    async readTask(input) { return (await client()).readTask(inputFor(serviceTaskReadSchema, input)); },
    async recoverTask(input) { return (await client()).recoverTask(inputFor(serviceTaskSelectorSchema, input)); },
    async readConversation(input) { return (await client()).readConversation(inputFor(conversationSchema, input)); },
    async cancelTask(input) { return (await client()).cancelTask(inputFor(serviceTaskSelectorSchema, input)); },
    async exportTask(input) { return (await client()).exportTask(inputFor(serviceTaskSelectorSchema, input)); },
    listKnowledgeBases: managed, inspectTaskUpstreamHistory: managed, planUploadBatch: managed, uploadBatch: managed,
    readUploadBatch: managed, reconcileUploadBatch: managed, resumeUploadBatch: managed, cancelUploadBatch: managed,
    async close() { closed = true; return opening ? (await opening).close() : { closed: true }; },
  });
}
export { main as runCLI } from '../cli/index.mjs';
export async function runStdio(app) { return (await import('../mcp/server.mjs')).runStdio(app); }
export const {
  IMAWebProtocolClient, IMAWebContractError, createIMAHttpTransport, IMAHttpTransportError,
  identifyKnowledgeCitations, normalizeKnowledgeSessionCheckpoint, isKnowledgeSessionCheckpointTransition,
  normalizeGeneralSessionCheckpoint, isGeneralSessionCheckpointTransition,
  normalizeScopedAgentCheckpoint, isScopedAgentCheckpointTransition,
  IMAWebAuthRefreshAttempt, IMAWebAuthRefreshError, createTaskResultContract,
} = protocol;
