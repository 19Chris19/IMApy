(function () {
  const panel = document.querySelector('#adminPanel');
  const section = document.querySelector('#modelPolicyPanel');
  if (!panel || !section) return;

  const title = document.createElement('h2');
  title.textContent = '问答模型设置';
  const description = document.createElement('p');
  description.textContent = '新会话默认使用快速模式。核对目录才会请求上游；读取本页不会扫码、续期或提问。';
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.textContent = '核对模型目录';
  const content = document.createElement('div');
  const feedback = document.createElement('p');
  feedback.setAttribute('role', 'status');
  section.append(title, description, refresh, content, feedback);

  let dirty = false, busy = false, enabled = false;

  function updateButtons() {
    refresh.disabled = busy || !enabled;
    const save = content.querySelector('button[type=submit]');
    if (save) save.disabled = busy;
  }

  async function api(method = 'GET', body) {
    const token = sessionStorage.getItem('ima-qa-admin-token') || '';
    const response = await fetch('/api/admin/model-policy' + (method === 'POST' ? '/refresh' : ''), {
      method,
      headers: {
        ...(token ? { 'X-IMA-Admin-Token': token } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw Error('model_policy_unavailable');
    return response.json();
  }

  function readDraft(form) {
    return {
      followOfficial: form.querySelector('input[value=official]').checked,
      defaultModelRef: form.querySelector('select').value,
      allowedModelRefs: [...form.querySelectorAll('input[type=checkbox]:checked')].map(input => input.value),
    };
  }

  function render(data, draft) {
    content.replaceChildren();
    enabled = data.enabled;
    const accounts = data.accounts || [];
    const state = document.createElement('p');
    state.textContent = !enabled ? '新内核尚未启用；现有问答保持原路径。' :
      '本账号设备上下文就绪 ' + accounts.filter(a => a.contextReady).length + '/' + accounts.length +
      '；模型目录有效 ' + accounts.filter(a => a.catalogCurrent).length + '/' + accounts.length +
      '。缺少新内核条件的账号不计入新路径容量。';
    content.append(state);
    updateButtons();
    if (!enabled) return;

    const models = new Map();
    for (const account of accounts) {
      for (const model of account.models || []) {
        const modes = models.get(model.modelRef)?.modes || [];
        models.set(model.modelRef, { ...model, modes: [...new Set([...modes, ...model.modes])] });
      }
    }
    const policy = draft || data.policy;
    const official = data.officialPolicy;
    const officialRefs = new Set(official.allowedModelRefs);
    const form = document.createElement('form');
    form.className = 'model-policy-form';
    const modeGroup = document.createElement('div');
    modeGroup.setAttribute('role', 'group');
    modeGroup.setAttribute('aria-label', '模型开放范围');
    let follow;
    for (const [value, text] of [
      ['official', '跟随官方内置模型（推荐）'],
      ['manual', '只开放我勾选的模型'],
    ]) {
      const label = document.createElement('label');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'model-policy-mode';
      radio.value = value;
      radio.checked = (policy.followOfficial === true) === (value === 'official');
      if (value === 'official') follow = radio;
      label.append(radio, document.createTextNode(text));
      modeGroup.append(label);
    }
    const hint = document.createElement('p');
    hint.textContent = '官方增减模型后，这里会在几分钟内自动跟上；自定义和付费模型不会开放。';

    const select = document.createElement('select');
    select.setAttribute('aria-label', '默认模型');
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = '请选择默认模型';
    select.append(empty);
    const checks = document.createElement('div');
    const heading = document.createElement('strong');
    heading.textContent = '允许公开使用的模型';
    checks.append(heading);
    for (const model of models.values()) {
      const option = document.createElement('option');
      option.value = model.modelRef;
      option.textContent = model.name;
      select.append(option);
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.value = model.modelRef;
      check.checked = policy.allowedModelRefs.includes(model.modelRef);
      label.append(check, document.createTextNode(model.name));
      checks.append(label);
    }
    const defaultRef = draft || !follow.checked ? policy.defaultModelRef : official.defaultModelRef;
    if (defaultRef && !models.has(defaultRef)) {
      const missing = document.createElement('option');
      missing.value = defaultRef;
      missing.textContent = '此前默认模型当前不可用';
      select.append(missing);
    }
    select.value = defaultRef;
    function updateMode() {
      checks.hidden = follow.checked;
      hint.hidden = !follow.checked;
      for (const option of select.options) {
        if (!option.value) continue;
        const outsideOfficial = follow.checked && !officialRefs.has(option.value);
        option.disabled = outsideOfficial || !models.get(option.value)?.modes.includes('quick');
        option.hidden = outsideOfficial && option.value !== select.value;
      }
    }
    updateMode();

    const save = document.createElement('button');
    save.type = 'submit';
    save.textContent = '保存模型设置';
    form.append(modeGroup, hint, select, checks, save);
    form.addEventListener('change', event => {
      dirty = true;
      if (event.target.name !== 'model-policy-mode') return;
      if (follow.checked && (!officialRefs.has(select.value) || !models.get(select.value)?.modes.includes('quick'))) {
        select.value = official.defaultModelRef;
      }
      updateMode();
    });

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const draft = readDraft(form);
      const next = {
        defaultModelRef: draft.defaultModelRef,
        allowedModelRefs: draft.followOfficial ? official.allowedModelRefs : draft.allowedModelRefs,
        ...(draft.followOfficial ? { followOfficial: true } : {}),
      };
      if (!next.defaultModelRef || select.selectedOptions[0]?.disabled || !next.allowedModelRefs.includes(next.defaultModelRef)) {
        feedback.textContent = '请选择可用的快速默认模型，并将它包含在允许范围中。';
        return;
      }
      busy = true;
      updateButtons();
      try {
        await api('PUT', next);
        render(await api());
        dirty = false;
        feedback.textContent = '已保存；仅影响新提交，不改写已有回答。';
        window.dispatchEvent(new Event('provider-model-policy-changed'));
      } catch {
        feedback.textContent = '未确认保存成功；原设置和保护状态保持，请核对后处理。';
      } finally {
        busy = false;
        updateButtons();
      }
    });
    content.append(form);
    updateButtons();
  }

  refresh.addEventListener('click', async () => {
    if (busy) return;
    const form = content.querySelector('form');
    const draft = dirty && form ? readDraft(form) : null;
    busy = true;
    updateButtons();
    try {
      render(await api('POST'), draft);
      feedback.textContent = draft ? '目录已核对；保留未保存的选择，请检查后保存。' :
        '目录核对完成；尚未保存模型设置。';
      window.dispatchEvent(new Event('provider-model-policy-changed'));
    } catch {
      feedback.textContent = '目录暂不可用；草稿和当前策略保持不变。';
    } finally {
      busy = false;
      updateButtons();
    }
  });
  const load = () => void api().then(data => render(data)).catch(() => {
    feedback.textContent = '模型设置暂不可读；不影响旧问答路径。';
  });
  const observer = new MutationObserver(() => {
    if (!panel.hidden) {
      observer.disconnect();
      load();
    }
  });
  observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  if (!panel.hidden) {
    observer.disconnect();
    load();
  }
})();
