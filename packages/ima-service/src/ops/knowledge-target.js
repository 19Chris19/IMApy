'use strict';

const { fail } = require('./state-files');
const { parseShareUrl, resolveSharedTarget } = require('../shared-kb-target');

const LIBRARY_ID = /^[1-9][0-9]{0,29}$/u;
const refusal = (code, statusCode) => fail(code, code, { statusCode });

// The two direct forms are local. Only an explicit share link can reach the resolver.
function knowledgeTarget(input) {
  const value = input.trim();
  if (LIBRARY_ID.test(value)) return value;
  let url;
  try { url = new URL(value); } catch { return null; }
  const ids = url.searchParams.getAll('knowledgeBaseId');
  if (url.origin === 'https://ima.qq.com' && !url.username && !url.password && ids.length === 1 && LIBRARY_ID.test(ids[0])) return ids[0];
  if (!url.searchParams.has('shareId')) return null;
  try {
    if (url.searchParams.size !== new Set(url.searchParams.keys()).size) throw Error();
    return new URL(parseShareUrl(url).url);
  } catch { throw refusal('knowledge_share_invalid', 400); }
}

async function resolveKnowledgeTarget(url) {
  try {
    const { knowledgeBaseId } = await resolveSharedTarget(url);
    if (LIBRARY_ID.test(knowledgeBaseId)) return knowledgeBaseId;
  } catch (error) {
    if (error?.code === 'share_login_required') throw refusal('knowledge_share_login_required', 403);
    if (error?.code !== 'share_metadata_unverified') throw refusal('knowledge_share_unavailable', 503);
  }
  throw refusal('knowledge_share_unreadable', 422);
}

module.exports = { LIBRARY_ID, knowledgeTarget, resolveKnowledgeTarget };
