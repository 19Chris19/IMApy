'use strict';

const STEPS = Object.freeze(Object.fromEntries(Object.entries({
  same_session: { label: '原 Session', say: '接着上次聊' },
  new_session: { label: '换个 Session', say: '还用这个账号' },
  other_account: { label: '换个账号', say: '别的官方账号' },
  backup: { label: '兜底账号', say: '用你自己的模型' },
  hold: { label: '先保留问题', say: '恢复后自动答' },
  look_up: { label: '回去查答案', say: '看它答完没有' },
  first_ask: { label: '新对话', say: '选一个能答的账号' },
}).map(([key, step]) => [key, Object.freeze(step)])));

const TROUBLES = Object.freeze(Object.fromEntries(Object.entries({
  unknown_outcome: { label: '断线', say: '不知道答没答完，先回原 Session 查。查到就直接给用户，查不到再换一个 Session 重问。', steps: ['look_up', 'new_session', 'other_account', 'backup', 'hold'] },
  session_lost: { label: 'Session 失效', say: '账号没有问题，在同一个账号里开个新 Session，带上最近几轮接着答。', steps: ['new_session', 'other_account', 'backup', 'hold'] },
  limited: { label: '限流', say: '是账号被限了，换 Session 没用。让它歇一会儿，直接换别的账号。', steps: ['other_account', 'backup', 'hold'] },
  account_unfit: { label: '账号用不了', say: '这次先换别的账号答。账号需要怎么处理，要看具体原因。', steps: ['other_account', 'backup', 'hold'] },
  model_gone: { label: '模型用不了', say: '当前线路的模型用不了，先找别的官方账号，都不行再用兜底。', steps: ['other_account', 'backup', 'hold'] },
  ima_error: { label: 'IMA 临时出错', say: '先换一个 Session 再试一次，还不行就换账号。', steps: ['new_session', 'other_account', 'backup', 'hold'] },
  refused: { label: 'IMA 拒答', say: '换谁答都一样，所以不重试，直接把原因告诉用户。', steps: [] },
}).map(([key, trouble]) => [key, Object.freeze({ ...trouble, steps: Object.freeze(trouble.steps) })])));

const LIMITS = Object.freeze({
  sends: 2,
  holdMs: 2 * 60 * 60 * 1000,
  busyWaitMs: 20_000,
  recentTurns: 3,
  recentChars: 6000,
  lookupMs: Object.freeze([0, 5_000, 15_000, 30_000, 60_000]),
  holdRetryMs: Object.freeze([30_000, 60_000, 120_000, 300_000]),
});

module.exports = { STEPS, TROUBLES, LIMITS };
