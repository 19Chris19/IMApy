'use strict';

const identifier = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const versionPattern = new RegExp(
  String.raw`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(${identifier}(?:\.${identifier})*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$`,
  'u',
);

function parseVersion(value) {
  if (typeof value !== 'string' || value.length > 200) return null;
  const match = versionPattern.exec(value);
  if (!match || match[0] !== value) return null;
  return { main: match.slice(1, 4).map(BigInt), pre: match[4]?.split('.') || [] };
}

const order = (a, b) => a === b ? 0 : a < b ? -1 : 1;
function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    const compared = order(a.main[i], b.main[i]);
    if (compared) return compared;
  }
  if (!a.pre.length || !b.pre.length) return order(!a.pre.length, !b.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const left = a.pre[i], right = b.pre[i];
    if (left === right) continue;
    const leftNumeric = /^\d+$/u.test(left), rightNumeric = /^\d+$/u.test(right);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftNumeric ? order(BigInt(left), BigInt(right)) : order(left, right);
  }
  return order(a.pre.length, b.pre.length);
}

module.exports = { parseVersion, compareVersions };
