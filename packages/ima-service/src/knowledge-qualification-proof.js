const { createHash } = require('node:crypto');
const { knowledgeAgentContractDigest } = require('./ima-knowledge-agent-contract');

const validProof = account => {
  const proof = account.webQualification || account.runtime?.webQualification;
  return Boolean(account.principalFingerprint && account.knowledgeBaseId && proof && proof.contract === knowledgeAgentContractDigest() &&
    proof.principalFingerprint === account.principalFingerprint &&
    proof.scope === createHash('sha256').update(String(account.knowledgeBaseId)).digest('hex') && proof.requests === 1 && proof.terminals === 1);
};

module.exports = { validProof };
