import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { ZodEffects } from 'zod';
import { VERSION } from '../app/index.mjs';
import { emptySchema, questionSchema, serviceQuestionSchema, taskReadSchema, taskSelectorSchema, serviceTaskReadSchema,
  serviceTaskSelectorSchema, conversationSchema, exportSchema, serviceExportSchema, serviceModelsSchema, agentError } from '../app/contracts.mjs';
import { PersonalAuthError } from '../../../ima-runtime/src/errors.mjs';

export function createMcpServer(app) {
  const server = new McpServer({ name: 'ima-standalone-local', version: VERSION });
  const service = app.mode === 'service';
  const register = (name, description, schema, action, { readOnly = true, online = false, idempotent = true } = {}) => {
    // The MCP SDK can validate a Zod v3 refinement but cannot discover its
    // object shape. Publish the fields and apply the cross-field rule here.
    const refined = schema instanceof ZodEffects;
    return server.registerTool(name, {
      description, inputSchema: refined ? schema.innerType() : schema,
      annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: idempotent, openWorldHint: online },
    }, async (input, extra) => {
      if (refined) {
        const parsed = schema.safeParse(input);
        if (!parsed.success) throw new McpError(ErrorCode.InvalidParams,
          `Input validation error: Invalid arguments for tool ${name}: ${parsed.error.issues[0].message}`);
        input = parsed.data;
      }
      try {
        const value = await action(input, extra), text = JSON.stringify(value);
        if (Buffer.byteLength(text) > 128 * 1024) throw new PersonalAuthError('agent_response_too_large');
        return { content: [{ type: 'text', text }], structuredContent: value };
      } catch (error) {
        const value = agentError(error);
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
      }
    });
  };
  register('ima_status', 'Check the selected profile locally. Shows direct sign-in state or service configuration status. To test service access and token, use ima_models.', emptySchema, () => app.status());
  register('ima_doctor', 'Check Node and the private state directory. Use before setup or when local state is unavailable. It makes no network request.', emptySchema, () => app.doctor());
  register('ima_capabilities', 'Read available client workflows and scoped historical evidence. Use to check which tasks this client can attempt with permission.', emptySchema, () => app.capabilities());
  register('ima_models', service
    ? 'Check service access and token, and list its available modelRef and quick/deep modes. Optionally pass the original conversationId to see its choices. On access failure check the service profile or ask its operator.'
    : 'List the signed-in account’s available modelRef and quick/deep modes. On auth failure check ima_status and follow its CLI sign-in or renewal guidance.',
  service ? serviceModelsSchema : emptySchema, (input, extra) => app.workflows.getModels({ ...input, signal: extra.signal }), { online: true });
  register('ima_libraries', service
    ? 'The service operator selects the knowledge base. This tool returns service_managed; omit knowledgeBaseId when asking the service.'
    : 'List knowledge base IDs visible to the signed-in account. Use the exact ID requested by the user. If several match, ask the user which to use.',
  emptySchema, (_, extra) => app.workflows.listKnowledgeBases({ signal: extra.signal }), { online: !service });
  register('ima_ask', service
    ? 'Start an authorized question against the service’s configured knowledge base. Send a saved requestKey and question; optionally select modelRef with mode. For an intentional followup use the original conversationId and a new requestKey. Returns a durable task receipt. Read ima_task or recover with the original key if disconnected.'
    : 'Start an authorized question. Save requestKey first and pass question, exact knowledgeBaseId, modelRef and mode. For an intentional followup pass the original conversationId and a new requestKey. Returns a task receipt; use ima_task for results or ima_recover_task after a disconnect.',
  service ? serviceQuestionSchema : questionSchema,
  (input, extra) => app.workflows.submitQuestion(input, { signal: extra.signal }), { readOnly: false, online: true });
  register('ima_task', 'Read an existing task by taskId or original requestKey. Default is summary; view=result returns the answer and citation map, with answerOffset for more text. Use view=events with afterEventId for progress. Poll queued or running tasks at least one second apart. A restart event replaces earlier partial text.', service ? serviceTaskReadSchema : taskReadSchema,
    input => app.workflows.readTask(input), { online: service });
  register('ima_recover_task', service
    ? 'Reconnect by original taskId or requestKey after losing the stream or receipt. Returns task status, answer so far and citations. Poll ima_task if queued or running; keep the same original key on a network error.'
    : 'Recover an existing task by taskId or original requestKey. If a scoped answer is uncertain, this explicitly checks the original upstream session once and saves the matched answer with citations. If still uncertain, report the recovery status and preserve the original key.',
  service ? serviceTaskSelectorSchema : taskSelectorSchema,
  (input, extra) => app.workflows.recoverTask(input, { signal: extra.signal }), { readOnly: false, online: true });
  register('ima_conversation', 'Read a conversation by its original conversationId. Returns available turn summaries. Reuse the ID for an intentional followup on the same profile.', conversationSchema,
    input => app.workflows.readConversation(input), { online: service });
  register('ima_cancel_task', service
    ? 'Explicitly request cancellation of the service task by taskId or original requestKey. Check the returned status; the upstream may already have acted.'
    : 'Stop a task owned by this running MCP process. Use taskId or original requestKey. Check localAbortRequested; upstream cancellation remains unconfirmed.',
  service ? serviceTaskSelectorSchema : taskSelectorSchema,
  input => app.workflows.cancelTask(input), { readOnly: false, online: service });
  register('ima_export_task', 'Return the existing task’s JSON result or Markdown with separate citation data. Pass taskId or the original key. For results too large for MCP use CLI export; mark incomplete answers as partial.',
    service ? serviceExportSchema : exportSchema, input => app.workflows.exportTask(input), { online: service });
  const originalClose = server.close.bind(server); let closing;
  server.close = () => closing ??= (async () => { try { await app.close?.(); } finally { await originalClose(); } })();
  server.server.onclose = () => { void server.close().catch(() => {}); };
  return server;
}
export async function runStdio(app) {
  const server = createMcpServer(app);
  await server.connect(new StdioServerTransport());
  const close = () => { void server.close().catch(() => {}); };
  process.once('SIGTERM', close); process.once('SIGINT', close);
  const onclose = server.server.onclose;
  server.server.onclose = () => { process.removeListener('SIGTERM', close); process.removeListener('SIGINT', close); onclose?.(); };
  return server;
}
