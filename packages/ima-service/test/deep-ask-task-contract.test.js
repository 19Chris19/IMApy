// The complete robot contract suite once more, with IMA_QA_DEEP_ASK_AS_TASK on.
process.env.SYNTHETIC_DEEP_ASK_AS_TASK = '1';
require('./bot-mount.test.js');
