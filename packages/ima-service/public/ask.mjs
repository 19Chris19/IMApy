import { createStreamReveal } from './ask-reveal.mjs';
import { startSetup } from './ask-setup.mjs';

const DEFAULT_EXAMPLES = [
  '新员工入职第一周，需要完成哪些事？',
  '出差报销要准备哪些材料？',
  '我们的退款规则是什么？',
];

const app = document.querySelector('#app');
const embedded = document.body.dataset.mode === 'embed';
const session = embedded || window.self !== window.top ? null : window.ImapyAdminSession.create();
const appearance = fetch('/api/ask-skin', { cache: 'no-store', credentials: 'same-origin' })
  .then(response => response.ok ? response.json() : {})
  .catch(() => ({}))
  .then(applySkin);

function applySkin(skin) {
  if (typeof skin.name === 'string' && skin.name) {
    document.title = skin.name;
    document.querySelector('#askName').textContent = skin.name;
  }
  if (/^#[\da-f]{6}$/iu.test(skin.accent)) app.style.setProperty('--blue', skin.accent);
  if (skin.logo === '/api/ask-skin/logo') {
    const original = app.querySelector('.name svg');
    const logo = new Image();
    logo.alt = '';
    logo.addEventListener('load', () => original.replaceWith(logo), { once: true });
    logo.src = skin.logo;
  }
  return Array.isArray(skin.examples) ? skin.examples : DEFAULT_EXAMPLES;
}

async function chat() {
  const examples = await appearance;
  window.startImapyAskChat({ createReveal: createStreamReveal, examples });
}

const viewport = window.visualViewport;
if (viewport) {
  const resize = () => {
    const keyboard = viewport.scale === 1 && viewport.height + 60 < window.innerHeight;
    app.toggleAttribute('data-keyboard', keyboard);
    if (keyboard) app.style.setProperty('--viewport-height', Math.floor(viewport.height) + 'px');
    else app.style.removeProperty('--viewport-height');
  };
  viewport.addEventListener('resize', resize);
  resize();
}

if (session) void startSetup({ session, done: chat });
else void chat();
