// Reviewed, metadata-stripped public binary artwork: { file: { sha256, bytes } }.
const screenshots = 'packages/ima-service/assets/readme/screenshots/';
export const README_MEDIA = Object.freeze(Object.fromEntries([
  ['account-management.png', 56589, '90c44025159b142c650a72350c36c2cb24be4c2ce9a8eea1d75d5cfa7c7bcd34'],
  ['admin-desktop.png', 123445, '3da03793e0a4efcfa71b24626dd5c3cc508f66c1722a330534dad9897e5fc04d'],
  ['ask.png', 47316, 'f2f1add6cae08efb86fda1d1db1e96de244467f3876f1b1f2c751dcb28afc91c'],
  ['console.png', 110447, 'c366b7eea2a06159fbb6349de07a1d8891d9a3e46a73d4a791b332005b13be93'],
  ['embed-page.png', 224191, 'eac1c8a5405effb221affa270e948753feceb769961281abcbe56ac43dd80e19'],
  ['qa-desktop.png', 143751, '3a5f81c15a23d3178eb0dd54852dcab5f27d06a7a8659ae1bbd5bab594667cd6'],
  ['qa-page.png', 207960, 'd35b80e1860c2d8fde917d06afb015b35dd7e10358c1c3708019a7cb7607ceb0'],
].map(([name, bytes, sha256]) => [screenshots + name, { bytes, sha256 }])));
