(function (root) {
  const marked = root.marked?.marked || root.marked;
  const purifier = root.DOMPurify;
  const allowedTags = [
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del',
    'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'a', 'table', 'thead', 'tbody',
    'tr', 'th', 'td', 'div', 'span', 'sup', 'button',
  ];

  function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function safeHref(value) {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch {
      return '';
    }
  }

  function stripKnownCitations(tokens, known) {
    for (const token of tokens || []) {
      if (token.type === 'link' && /^@context-ref\?id=\d+$/u.test(String(token.href || ''))
          && known.has(Number(token.text))) {
        token.type = 'text';
        token.text = '';
        token.tokens = [];
        continue;
      }
      if (token.type === 'text') {
        if (Array.isArray(token.tokens)) stripKnownCitations(token.tokens, known);
        else token.text = token.text.replace(/(?<!\\)\[(\d+)\]/gu,
          (whole, index) => known.has(Number(index)) ? '' : whole);
      } else if (!['code', 'codespan', 'link', 'image'].includes(token.type)) {
        if (Array.isArray(token.tokens)) stripKnownCitations(token.tokens, known);
        for (const item of token.items || []) stripKnownCitations(item.tokens, known);
        for (const cell of [...(token.header || []), ...(token.rows || []).flat()]) {
          stripKnownCitations(cell.tokens, known);
        }
      }
    }
  }

  function tableCells(line) {
    const inner = line.trim().replace(/^\|/u, '').replace(/(?<!\\)\|$/u, '');
    return inner.split(/(?<!\\)\|/u).map((cell) => cell.trim());
  }

  function isBrokenTableHeader(line, next) {
    if (!line.includes('|') || !next.includes('|') || !/^[\s|:\-]+$/u.test(next)) return false;
    const header = tableCells(line);
    const separator = tableCells(next);
    return header.length < 2 || header.length !== separator.length
      || separator.some((cell) => !/^:?-{3,}:?$/u.test(cell));
  }

  function partitionMalformedTables(input) {
    const lines = input.split('\n');
    const parts = [];
    let plain = [];
    let fence = '';
    let mathBlock = false;
    let table = false;
    const flush = () => { if (plain.length) parts.push({ type: 'markdown', text: plain.join('\n') }); plain = []; };
    for (let index = 0; index < lines.length;) {
      const line = lines[index];
      const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
      if (fence || marker || mathBlock || /^\s*\$\$\s*$/u.test(line)) {
        plain.push(line);
        if (marker) {
          if (!fence) fence = marker;
          else if (marker[0] === fence[0] && marker.length >= fence.length) fence = '';
        }
        if (!fence && /^\s*\$\$\s*$/u.test(line)) mathBlock = !mathBlock;
        index += 1; continue;
      }
      const next = lines[index + 1] || '';
      const brokenHeader = isBrokenTableHeader(line, next);
      // A complete header and rule make every following row part of that table.
      if (!line.includes('|')) table = false;
      else if (!brokenHeader && /^[\s|:\-]*-[\s|:\-]*$/u.test(next) && next.includes('|')) table = true;
      const flatRow = !table && !next && (line.match(/(?<!\\)\|/gu) || []).length >= 3 && line.length >= 80;
      if (!brokenHeader && !flatRow) { plain.push(line); index += 1; continue; }
      flush();
      const raw = [line];
      index += 1;
      if (brokenHeader) {
        raw.push(lines[index]); index += 1;
        while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
          raw.push(lines[index]); index += 1;
        }
      }
      parts.push({ type: 'malformed-table', text: raw.join('\n') });
    }
    flush();
    return parts;
  }

  function editAnswerTokens(source, edit, breaks = false) {
    const edits = [];
    // Work from parser token boundaries so code, links and escaped literals stay intact.
    function visit(tokens, lower, upper, parent) {
      let cursor = lower;
      for (const token of tokens || []) {
        const at = token.raw ? source.indexOf(token.raw, cursor) : -1;
        const located = at >= cursor && at + token.raw.length <= upper;
        const start = located ? at : cursor;
        const end = located ? at + token.raw.length : upper;
        if (located) edit(token, start, end, edits, parent);
        if (!['code', 'codespan', 'link', 'image', 'html', 'escape'].includes(token.type)) {
          let childCursor = visit(token.tokens, start, end, token.type);
          for (const item of token.items || []) childCursor = visit(item.tokens, childCursor, end, 'list');
          for (const cell of [...(token.header || []), ...(token.rows || []).flat()]) childCursor = visit(cell.tokens, childCursor, end, 'table');
          if (!located) cursor = childCursor;
        }
        if (located) cursor = end;
      }
      return cursor;
    }
    visit(marked.lexer(source, { gfm: true, breaks }), 0, source.length);
    if (!edits.length) return source;
    const pieces = [];
    let offset = 0;
    for (const [start, end, replacement = ''] of edits.sort((a, b) => a[0] - b[0])) {
      if (start < offset) continue;
      pieces.push(source.slice(offset, start), replacement);
      offset = end;
    }
    return pieces.join('') + source.slice(offset);
  }

  function prepareLegacyAnswer(raw) {
    const input = String(raw ?? '');
    const suspect = input.length >= 200 && !/\s/u.test(input);
    if (/\s/u.test(input) || !/#{2,4}[\p{Script=Han}]/u.test(input) || /(?:[`|]|https?:\/\/|www\.)/iu.test(input)) {
      return { text: input, changed: false, suspect };
    }
    const text = input.replace(/(^|[。！？；：])(?=#{2,4}[\p{Script=Han}])/gu, '$1\n\n')
      .replace(/(#{2,4}[\p{Script=Han}][^#。！？；：]*)(?=#{2,4}[\p{Script=Han}])/gu, '$1\n\n')
      .replace(/(^|\n\n)(#{2,4})(?=[\p{Script=Han}])/gu, '$1$2 ');
    return { text, changed: text !== input, suspect };
  }

  const gluedHeading = /[。！？.!?：:…）)”」》](?=#{1,6}[ \t]+)/gu;
  const internalCitation = /\[citation:markdown_\d+\]|\[m markdown_\d+\]|【citation:markdown_\d+】/gu;
  const internalPrefixes = ['[citation:markdown_', '[m markdown_', '【citation:markdown_'];
  const tightHeading = /^ {0,3}#{2,6}(?=\p{Script=Han})/u;
  const tightNumber = /^ {0,3}\d{1,9}\.(?=[^\s\d.])/u;
  const listMarker = /^(?:([-+*])|(\d{1,9}[.)]))[ \t]+\S/u;
  const answerRepairCandidate = /[。！？.!?：:…）)”」》]#{1,6}[ \t]+|^ {0,3}#{2,6}\p{Script=Han}|^ {0,3}\d{1,9}\.[^\s\d.]|[:：](?:[-+*]|\d{1,9}[.)])[ \t]+|\n {0,3}-{2,}[ \t]*(?:\n|$)|\[(?:citation:markdown_|m markdown_)|【citation:markdown_/mu;

  function prepareAnswerMarkdown(value, streaming = false) {
    let source = String(value ?? '');
    if (/#{2,4}\p{Script=Han}/u.test(source)) source = prepareLegacyAnswer(source).text;
    const tailAt = streaming ? Math.max(source.lastIndexOf('['), source.lastIndexOf('【')) : -1;
    const tail = tailAt === -1 ? '' : source.slice(tailAt);
    const hiddenTail = tailAt !== -1 && internalPrefixes.some(prefix => prefix.startsWith(tail) ||
      (tail.startsWith(prefix) && /^\d*$/u.test(tail.slice(prefix.length))));
    if (!marked || (!answerRepairCandidate.test(source) && !hiddenTail)) return source;
    return editAnswerTokens(source, (token, start, end, edits, parent) => {
      if (token.type === 'heading' && token.depth === 2 && token.raw.includes('\n')) {
        const rule = /\n( {0,3})(-{2,})[ \t]*(?=\n|$)/u.exec(token.raw);
        if (rule) {
          const at = start + rule.index + 1;
          edits.push([at, at + rule[0].length - 1, '\n' + rule[1] + (rule[2].length === 2 ? '---' : rule[2])]);
        }
      }
      if (token.type !== 'text' || token.tokens) return;
      if (token.raw.includes('markdown_')) {
        for (const match of token.raw.matchAll(internalCitation)) {
          edits.push([start + match.index, start + match.index + match[0].length]);
        }
      }
      if (hiddenTail && end === source.length && start <= tailAt) edits.push([tailAt, end]);
      if (parent !== 'paragraph') return;
      for (const match of token.raw.matchAll(gluedHeading)) {
        const boundary = start + match.index + 1;
        if (/^#{1,6}[ \t]+\S/u.test(source.slice(boundary))) edits.push([boundary, boundary, '\n\n']);
      }
      const atLineStart = start === 0 || source[start - 1] === '\n';
      if (atLineStart) {
        const heading = tightHeading.exec(token.raw);
        if (heading) edits.push([start + heading[0].length, start + heading[0].length, ' ']);
        const numbered = tightNumber.exec(token.raw);
        if (numbered) {
          const lineEnd = source.indexOf('\n', start);
          const prevStart = start ? source.lastIndexOf('\n', start - 2) + 1 : 0;
          if ((lineEnd !== -1 && tightNumber.test(source.slice(lineEnd + 1))) ||
              (start !== 0 && tightNumber.test(source.slice(prevStart, start - 1)))) {
            edits.push([start + numbered[0].length, start + numbered[0].length, ' ']);
          }
        }
      }
      if (!/[:：]/u.test(token.raw)) return;
      const lineEnd = source.indexOf('\n', start);
      if (lineEnd === -1) return;
      const next = listMarker.exec(source.slice(lineEnd + 1).replace(/^ {0,3}/u, ''));
      if (!next) return;
      for (const colon of token.raw.matchAll(/[:：]/gu)) {
        const at = start + colon.index + 1;
        // The item may open with emphasis, code or a link, which is a separate token.
        const first = listMarker.exec(source.slice(at, lineEnd));
        if (first && (first[1] ? first[1] === next[1] : first[2]?.at(-1) === next[2]?.at(-1))) {
          edits.push([at, at, '\n\n']);
          break;
        }
      }
    }, true);
  }

  const pairedStrong = /^\*\*(?![\s*])((?:\\[^\n]|[^*\n]|\*(?!\*))+?)(?<!\s)\*\*(?!\*)/u;
  const wordCharacter = /[\p{Script=Latin}\p{N}]/u;
  class AnswerTokenizer extends (marked?.Tokenizer || class {}) {
    del(source, masked, previous) {
      return source.startsWith('~~') ? super.del(source, masked, previous) : undefined;
    }

    emStrong(source, masked, previous) {
      const ordinary = super.emStrong(source, masked, previous);
      if (!source.startsWith('**')) return ordinary;
      const paired = pairedStrong.exec(source);
      if (!paired) return ordinary;
      const [raw, text] = paired;
      if (wordCharacter.test(previous) && wordCharacter.test(source[raw.length] || '')) {
        return { type: 'text', raw, text: raw };
      }
      return ordinary?.raw === raw ? ordinary : { type: 'strong', raw, text, tokens: this.lexer.inlineTokens(text) };
    }
  }

  function stripInternalCitations(value) {
    const source = String(value ?? '');
    if (!marked || !source.includes('markdown_')) return source;
    return editAnswerTokens(source, (token, start, _end, edits) => {
      if (token.type !== 'text' || token.tokens) return;
      for (const mark of token.raw.matchAll(internalCitation)) {
        edits.push([start + mark.index, start + mark.index + mark[0].length]);
      }
    });
  }

  function renderMarkdown(source, options) {
    const renderer = new marked.Renderer();
    renderer.html = ({ text }) => escapeHtml(text);
    renderer.image = () => '<span class="answer-unsupported-media">图片内容尚未接通</span>';
    renderer.link = (token) => {
      const { href, title, tokens } = token;
      if (options.presentation === 'chat_v1' && root.ChatPresentation) {
        const citation = root.ChatPresentation.citation(token, options);
        if (citation !== null) return citation;
      }
      const label = marked.Parser.parseInline(tokens || [], { renderer });
      const safe = options.presentation === 'chat_v1' && root.ChatPresentation ? root.ChatPresentation.webUrl(href) : safeHref(href);
      return safe
        ? `<a href="${escapeHtml(safe)}"${title ? ` title="${escapeHtml(title)}"` : ''} target="_blank" rel="noopener noreferrer">${label}</a>`
        : label;
    };
    if (options.inlineSources && options.numbered?.size) {
      const text = renderer.text.bind(renderer);
      renderer.text = token => {
        if (token.tokens || token.chatInMath) return text(token);
        return text(token).replace(/(?<!\\)\[(\d{1,6})\](?!\()/gu, (whole, number) => {
          const key = options.numbered.get(number);
          if (!key) return whole;
          const [kind, ...id] = key.split(':');
          return root.ChatPresentation.citation({ text: number, href: `@${kind}-ref?id=${encodeURIComponent(id.join(':'))}` }, options) ?? whole;
        });
      };
    }
    const tokens = marked.lexer(source, { gfm: true, breaks: true, tokenizer: new AnswerTokenizer() });
    const known = new Set((options.sourceIndexes || []).map(Number)
      .filter((index) => Number.isSafeInteger(index) && index > 0));
    if (options.presentation === 'chat_v1' && root.ChatPresentation) root.ChatPresentation.protectMath(tokens);
    else if (known.size) stripKnownCitations(tokens, known);
    return marked.parser(tokens, { renderer, gfm: true, breaks: true });
  }

  function formatAnswerHtml(markdown, options = {}) {
    if (!marked || !purifier) throw new Error('Answer renderer dependencies are unavailable');
    const input = prepareAnswerMarkdown(String(markdown ?? '').replace(/\r\n?/gu, '\n'), options.streaming === true);
    if (!input.trim()) return '<p></p>';
    const rendered = partitionMalformedTables(input).map((part) => part.type === 'markdown'
      ? renderMarkdown(part.text, options)
      : `<div class="answer-table-fallback">${escapeHtml(part.text).replace(/\n/gu, '<br>')}</div>`).join('');
    const cleaned = purifier.sanitize(rendered, {
      ALLOWED_TAGS: allowedTags,
      ALLOWED_ATTR: ['href', 'title', 'target', 'rel', 'class', 'start', 'align', 'type', 'aria-label', 'aria-haspopup', 'aria-expanded', 'data-citation-key'],
    });
    const container = root.document.createElement('div');
    container.innerHTML = cleaned;
    for (const table of container.querySelectorAll('table')) {
      table.classList.add('answer-table');
      const headings = [...table.querySelectorAll('thead th')].map((cell) => cell.textContent.trim());
      for (const row of table.querySelectorAll('tbody tr')) {
        [...row.children].forEach((cell, index) => {
          if (headings[index]) cell.setAttribute('data-label', headings[index]);
        });
      }
      const wrap = root.document.createElement('div');
      wrap.className = table.querySelectorAll('thead th').length > 3 ? 'answer-table-wrap is-wide' : 'answer-table-wrap';
      table.replaceWith(wrap);
      wrap.append(table);
    }
    for (const block of container.querySelectorAll('pre')) block.classList.add('answer-code');
    if (options.presentation === 'chat_v1') root.ChatPresentation?.decorate(container, options);
    return container.innerHTML;
  }

  const live = new Set(['aria-expanded', 'aria-controls', 'data-more']);
  // Growing text changes a block in place, so a finger resting on it, or a table
  // already scrolled sideways, is never pulled out from under the reader.
  function patch(node, next) {
    if (node.nodeType !== next.nodeType || node.nodeName !== next.nodeName) { node.replaceWith(next); return; }
    if (node.nodeType !== 1) { if (node.data !== next.data) node.data = next.data; return; }
    for (const { name } of [...node.attributes]) if (!next.hasAttribute(name) && !live.has(name)) node.removeAttribute(name);
    for (const { name, value } of next.attributes) if (node.getAttribute(name) !== value && !(live.has(name) && node.hasAttribute(name))) node.setAttribute(name, value);
    const before = [...node.childNodes], after = [...next.childNodes];
    after.forEach((child, index) => { if (before[index]) patch(before[index], child); else node.append(child); });
    for (const child of before.slice(after.length)) child.remove();
  }

  function updateAnswerElement(element, markdown, options = {}) {
    const template = root.document.createElement('template');
    template.innerHTML = formatAnswerHtml(markdown, options);
    const next = [...template.content.children];
    const current = [...element.children];
    let stable = 0;
    while (stable < current.length && stable < next.length
      && (root.ChatPresentation?.stableHtml(current[stable]) || current[stable].outerHTML) === next[stable].outerHTML) stable += 1;
    for (const extra of current.slice(next.length)) extra.remove();
    next.slice(stable).forEach((block, index) => {
      const previous = current[stable + index];
      if (previous) patch(previous, block);
      else element.append(block);
    });
    if (options.presentation === 'chat_v1') root.ChatPresentation?.bind(element, options);
  }

  root.ImaAnswerRenderer = { formatAnswerHtml, updateAnswerElement, prepareLegacyAnswer, stripInternalCitations };
})(globalThis);
