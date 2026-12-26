'use strict';

// Public diagnostics are a fixed vocabulary, never upstream messages or arbitrary codes.
const SAFE_FAILURES = new Set([
  'own_model_invalid', 'own_model_not_found', 'own_model_limit_reached', 'own_model_is_default',
  'own_model_key_required', 'own_model_storage_unavailable', 'own_model_address_denied', 'own_model_key_rejected',
  'own_model_balance', 'own_model_rate_limited', 'own_model_not_available', 'own_model_timeout', 'own_model_unreachable',
  'own_model_response_invalid', 'own_model_daily_limit', 'own_library_not_configured', 'own_library_key_rejected',
  'own_library_not_found', 'own_library_response_invalid', 'own_library_unreachable',
  'own_model_rejected', 'own_model_service_error', 'own_model_filtered', 'own_library_rejected',
  'model_account_unavailable', 'model_knowledge_scope_mismatch', 'model_catalog_unavailable', 'model_library_catalog_unavailable', 'model_principal_unproved', 'model_device_context_missing', 'kernel_task_route_required', 'model_selection_unavailable', 'model_kernel_unavailable', 'kernel_session_conflict', 'credential_generation_stale',
  'ima_web_auth_denied', 'ima_web_dispatch_uncertain', 'ima_web_restore_history_unproved', 'ima_web_model_unavailable',
  'upstream_headers_timeout', 'upstream_idle_timeout', 'upstream_buffer_limit',
  'upstream_connection_interrupted', 'upstream_terminal_missing', 'upstream_terminal_duplicate',
  'upstream_empty_answer', 'upstream_event_after_terminal', 'upstream_stream_missing',
  'upstream_stream_chunk_invalid', 'upstream_stream_too_large', 'upstream_event_too_large',
  'upstream_stream_invalid_utf8', 'upstream_event_name_duplicate', 'upstream_sse_field_unsupported',
  'upstream_event_data_missing', 'upstream_event_json_invalid', 'upstream_message_text_missing',
  'upstream_source_kind_unknown', 'upstream_source_proof_failed', 'upstream_source_proof_invalid',
  'upstream_status_notice_without_semantic', 'protocol_variant_unrecognized',
  'upstream_auth', 'upstream_quota', 'upstream_temporary', 'upstream_bad_request',
  'upstream_upstream_service', 'upstream_rejected', 'upstream_terminal_unknown', 'upstream_failed',
  'protocol_signature_depth_exceeded', 'protocol_signature_fields_exceeded',
  'protocol_signature_field_forbidden', 'protocol_signature_array_exceeded', 'upstream_limit_invalid',
  'queue_wait_timeout', 'task_capacity', 'timeout', 'openapi_quota_exceeded', 'local_rag_index_missing',
  'recent_context_unavailable', 'retrieval_policy_unsatisfied', 'bot_capacity_unavailable',
  'bot_evidence_invalid', 'bot_policy_unavailable', 'conversation_mode_conflict',
  'session_profile_conflict', 'retrieval_mode_conflict',
]);

function safeTaskFailureReason(code, fallback = 'upstream_failed') {
  return SAFE_FAILURES.has(code) ? code : fallback;
}

module.exports = { safeTaskFailureReason };
