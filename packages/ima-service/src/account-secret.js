'use strict';

const crypto = require('node:crypto');
const keyOf = material => crypto.createHash('sha256').update(String(material)).digest();

function encryptText(text, material) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyOf(material), iv);
  const ciphertext = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptText(secret, material) {
  if (!secret?.ciphertext || !secret.iv || !secret.tag) throw new Error('Account secret is missing or malformed');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyOf(material), Buffer.from(secret.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(secret.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(secret.ciphertext, 'base64')), decipher.final(),
  ]).toString('utf8');
}

module.exports = { keyOf, encryptText, decryptText };
