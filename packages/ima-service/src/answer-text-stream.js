'use strict';

const { assistantNotice, PRODUCT, VENDOR } = require('./assistant-identity');

const MAX_PENDING = 128;
const INTERNAL_REF = /(?:^|[^\p{L}\p{N}_])markdown_\d+(?![\p{L}\p{N}_])/iu;
const CONTEXT_REF = '@context-ref?id=';
const COMPLETE_CONTEXT_REF = /^[(（]@context-ref\?id=\d{1,6}[)）]\s*$/iu;

function sanitizeIMAAnswerText(answer, options) {
  const text = createAnswerTextStream(options);
  return text.push(answer) + text.finish();
}

function createReferenceStream(preserveCitations) {
  let whitespace = '';
  let candidate = '';
  let candidateClosed = false;
  let previousLabel = '';
  let legacy = false;
  let escaped = false;
  let afterLabel = false;
  let linkDepth = 0;
  let heading = '';
  let recent = '';
  let url = false;

  const updateCode = createCodeTracker();

  function isInternalRef() {
    return INTERNAL_REF.test(candidate.slice(1, -1));
  }

  function flushPending() {
    const value = whitespace + previousLabel + candidate;
    whitespace = previousLabel = candidate = '';
    candidateClosed = legacy = false;
    return value;
  }

  function push(chunk) {
    let output = '';
    for (const char of String(chunk || '')) {
      const afterSentence = /[。！？.!?]$/u.test(recent);
      const inUrl = url;
      recent = (recent + char).slice(-4);
      url = !/\s/u.test(char) && (url || recent.endsWith('://') || /www\.$/iu.test(recent));

      const wasEscaped = escaped;
      escaped = char === '\\' && !wasEscaped;
      const startsLink = char === '(' && afterLabel && !wasEscaped;
      const referenceLabel = char === '[' && afterLabel && !wasEscaped;
      afterLabel = char === ']' && !wasEscaped;
      const inCode = updateCode(char, wasEscaped);

      if (candidateClosed) {
        if (startsLink || !isInternalRef()) output += flushPending();
        else if (referenceLabel && candidate.startsWith('[')) {
          previousLabel = candidate;
          candidate = char;
          candidateClosed = false;
          continue;
        }
        else flushPending();
      }
      if (legacy) {
        const next = candidate + char;
        const remainder = next.slice(1).toLowerCase();
        if (next.length <= MAX_PENDING && (CONTEXT_REF.startsWith(remainder) ||
            (remainder.startsWith(CONTEXT_REF) && /^\d{0,6}[)）]?\s*$/u.test(remainder.slice(CONTEXT_REF.length))))) {
          candidate = next;
          continue;
        }
        output += flushPending();
      }
      if (candidate) {
        if (candidate.length < MAX_PENDING && !inCode && !wasEscaped && !/[\[【\x60~\\\r\n]/u.test(char)) {
          const closingBracket = candidate.startsWith('[') ? ']' : '】';
          candidate += char;
          candidateClosed = char === closingBracket;
          // Ordinary labels can be emitted as soon as their closing bracket arrives.
          if (candidateClosed && !isInternalRef()) output += flushPending();
          continue;
        }
        output += flushPending();
      }

      if (heading) {
        if (char === '#' && heading.length < 6) {
          heading += char;
          continue;
        }
        if (char === ' ' || char === '\t') output += '\n\n';
        output += heading;
        heading = '';
      }

      if (startsLink && !inCode) {
        linkDepth++;
      } else if (linkDepth && !wasEscaped) {
        if (char === '(') linkDepth++;
        if (char === ')') linkDepth--;
        if (char === '\r' || char === '\n') linkDepth = 0;
      }

      if (!inCode && !linkDepth && !wasEscaped && !inUrl && char === '#' && afterSentence) {
        output += flushPending();
        heading = char;
      } else if (!inCode && !linkDepth && !wasEscaped && (char === '【' || (char === '[' && !referenceLabel))) {
        candidate = char;
      } else if (!inCode && !linkDepth && !wasEscaped && !preserveCitations && (char === '(' || char === '（') && !startsLink) {
        candidate = char;
        legacy = true;
      } else if (!inCode && !linkDepth && !wasEscaped && /\s/u.test(char)) {
        whitespace += char;
        // A leaked bracket removes horizontal space only. A terminal legacy
        // suffix may still consume a preceding line break, as it did before.
        if (preserveCitations && (char === '\r' || char === '\n')) output += flushPending();
        else if (whitespace.length > MAX_PENDING) {
          output += whitespace[0];
          whitespace = whitespace.slice(1);
        }
      } else {
        output += flushPending() + char;
      }

      if ((candidate === '[' || candidate === '【') && /[\r\n]/u.test(whitespace)) {
        const lastBreak = Math.max(whitespace.lastIndexOf('\r'), whitespace.lastIndexOf('\n'));
        output += whitespace.slice(0, lastBreak + 1);
        whitespace = whitespace.slice(lastBreak + 1);
      }
    }
    return output;
  }

  return {
    push,
    finish() {
      const discard = (candidateClosed && isInternalRef()) || (legacy && COMPLETE_CONTEXT_REF.test(candidate));
      const final = flushPending() + heading;
      heading = '';
      return discard ? '' : final;
    },
  };
}

function createCodeTracker() {
  let indent = 0;
  let run = null;
  let fence = null;
  let closingFence = false;
  let inline = 0;
  let blankLine = false;
  function updateCode(char, wasEscaped) {
    if (run && char !== run.char) {
      if (fence) {
        closingFence = run.atMargin && run.char === fence.char && run.size >= fence.size;
      } else if (inline) {
        if (run.char === '`' && run.size === inline) inline = 0;
      } else if (run.atMargin && run.size >= 3) {
        fence = run;
      } else if (run.char === '`') {
        inline = run.size;
      }
      run = null;
    }

    const inCode = Boolean(fence || inline);
    if (char === '\n' || char === '\r') {
      if (closingFence) fence = null;
      closingFence = false;
      indent = 0;
      if (char === '\n') {
        if (blankLine) inline = 0;
        blankLine = true;
      }
    } else {
      if (char !== ' ' && char !== '\t') blankLine = false;
      if (char !== ' ' && char !== '\t') closingFence = false;
      if (run && char === run.char) run.size++;
      else if ((char === '`' || char === '~') && !wasEscaped) {
        if (char === '`' || indent >= 0) run = { char, size: 1, atMargin: indent >= 0 };
      }
      indent = char === ' ' && indent >= 0 && indent < 3 ? indent + 1 : -1;
    }
    return inCode;
  }

  return updateCode;
}

module.exports = { createAnswerTextStream, sanitizeIMAAnswerText };

const SENTENCE_END = /[。！？!?\r\n]/u;
const WORD_CHAR = /[a-z0-9_]/iu;
const SELF_HEADS = [
  "我是", "我就是", "我叫", "我由", "我基于", "我的底层", "我的模型", "我的名字", "我的开发", "我的背后", "我的团队", "我的身份", "我背后", "我使用的", "我用的", "作为", "本助手",
  "i am", "i'm", "i was", "as an", "as a", "my name is", "不是",
];
const INDIRECT_HEADS = ["这个助手", "本产品", "this assistant", "this product"];
const KNOWLEDGE_BASE = "知识库";
const PRODUCT_SUFFIXES = ["copilot", "首页问答", "使用指南", "使用说明", "帮助文档"];
const PRODUCT_LABELS = ["", "腾讯", "腾讯的"].flatMap(prefix =>
  ["", KNOWLEDGE_BASE, ...PRODUCT_SUFFIXES].map(suffix => prefix + "ima" + suffix));
// Recognize 知识库 as a continuation so the product name is removed without consuming the noun.
const IMA_NAME = "i[ .]*m[ .]*a(?![a-z0-9_])(?:[ .]*(?:(?=" + KNOWLEDGE_BASE + ")|" + PRODUCT_SUFFIXES.join("|") + "))?";
const PRODUCT_PHRASE = new RegExp("^(?:腾讯(?:的)?[ .]*)?" + IMA_NAME, "iu");
const ROLE = /(?:助手|机器人|大模型|语言模型|(?:人工智能|ai)(?!工程师)|assistant|language model|chatbot|robot)/iu;
const OTHER_ROLE = /(?:产品经理|工程师|用户|学生|游戏|student|product manager|engineer|user|game)/iu;
const VENDOR_AT_START = new RegExp("^(?:" + VENDOR.source + ")(?=$|[^a-z])", "iu");
const VENDOR_ROLE = new RegExp("(?:" + VENDOR.source + ")(.{0,16}?)(?:助手|机器人|大模型|语言模型|模型|ai|assistant|model|chatbot)", "iu");
const VENDOR_ATTRIBUTION = new RegExp("(?:由|被|基于|使用|搭载|背后|底层|来自|developed by|built by|made by|trained by|powered by|based on).{0,16}(?:" + VENDOR.source + ")", "iu");
const normalize = value => value.normalize('NFKC').toLowerCase().replaceAll('’', "'");
const normalizedProduct = value => normalize(value).replace(/[ .\t]/gu, '');

// Replaces the clauses that say who the assistant is and returns the rest of the sentence unchanged.
function cleanIdentitySentence(sentence, name, suspicious) {
  const lead = /^\s*/u.exec(sentence)[0];
  const body = sentence.slice(lead.length);
  const normalized = normalize(body);
  const clauses = body.split(/(?=[，,；;])/u);
  const first = normalize(clauses[0]);
  const headline = /^(?:我是|我就是|我叫|我由|(?:i am|i'm|i was|my name is)\s+)\s*/u.exec(normalized);
  const self = SELF_HEADS.some(head => normalized.startsWith(head));
  const indirect = suspicious && INDIRECT_HEADS.some(head => normalized.startsWith(head));
  const profession = OTHER_ROLE.test(first);
  // A later clause counts only when the first one already describes an assistant.
  const claim = suspicious || ROLE.test(first) ? normalized : first;
  const namedRole = VENDOR_ROLE.exec(claim);
  const visibleName = headline && VENDOR_AT_START.test(normalized.slice(headline[0].length));
  const firstPerson = self && (!/^(?:作为|as an? )/u.test(normalized) || ROLE.test(first) && !profession);
  const denial = /^不是/u.test(normalized) && VENDOR.test(normalized) && /[，,]\s*我/u.test(normalized);
  if (denial || (firstPerson || indirect) && !profession && (
    PRODUCT.test(claim) || visibleName || VENDOR_ATTRIBUTION.test(claim) ||
    namedRole && !OTHER_ROLE.test(namedRole[1]) || suspicious && ROLE.test(normalized)
  )) {
    let end = 1;
    while (end < clauses.length && (denial || VENDOR.test(normalize(clauses[end])) || suspicious && ROLE.test(clauses[end]))) end++;
    const removed = clauses.slice(0, end).join('');
    const rest = end < clauses.length ? clauses.slice(end).join('') : /[。！？.!?\r\n]+$/u.exec(body)?.[0] || '';
    const bold = ['**', '__'].filter(mark => removed.split(mark).length % 2 === 0).join('');
    const replacement = /^(?:i am|i'm|i was|my name|as an? |this )/u.test(normalized) ? "I'm " : '我是';
    return { text: lead + replacement + name + bold, rest, kept: lead.length + rest.length };
  }
  const product = PRODUCT_PHRASE.exec(normalized);
  if (product && !normalized.startsWith(KNOWLEDGE_BASE, product[0].length)) return { text: lead, rest: '', kept: 0 };
  return { text: '', rest: sentence, kept: sentence.length };
}

function createIdentityTextStream(name, suspicious, inspectSentenceStart = true) {
  const updateCode = createCodeTracker();
  let escaped = false;
  let atStart = inspectSentenceStart;
  let lead = '';
  let sentence = '';
  let token = '';
  let wrapper = '';
  let pendingSpace = '';
  let recent = '';
  let url = false;
  let label = false;
  let linkDepth = 0;
  let deleted = 0;
  let removed = false;

  function inlineText(char, protectedText, followsWord) {
    let output = '';
    if (token) {
      const folded = normalizedProduct(token);
      const next = normalizedProduct(token + char);
      const endOfSentence = PRODUCT_LABELS.includes(folded) && /\.$/u.test(token) && /[ \t]/u.test(char);
      if (!protectedText && !endOfSentence && !SENTENCE_END.test(char) && token.length < 28 &&
          PRODUCT_LABELS.some(word => word.startsWith(next))) {
        token += char;
        return '';
      }
      const spaced = /[ \t.]$/u.test(token);
      if (PRODUCT_LABELS.includes(folded) &&
          (folded.endsWith(KNOWLEDGE_BASE) || protectedText || spaced || !WORD_CHAR.test(normalize(char)))) {
        const matched = PRODUCT_PHRASE.exec(normalize(token));
        const suffix = matched ? token.slice(matched[0].length) : '';
        const closesWrapper = (wrapper === '(' && char === ')') || (wrapper === '（' && char === '）');
        if (closesWrapper && !suffix.startsWith(KNOWLEDGE_BASE)) {
          wrapper = pendingSpace = token = '';
          return '';
        }
        if (wrapper || !/[，、；：,.!?;:。！？\r\n]/u.test(suffix || char)) output += pendingSpace;
        output += wrapper + (/[ \t]/u.test(char) ? suffix.replace(/[ \t]+$/u, '') : suffix);
        if (suffix.startsWith('.')) atStart = inspectSentenceStart;
        removed = true;
      } else output += pendingSpace + wrapper + token;
      wrapper = '';
      pendingSpace = '';
      token = '';
    }
    if (wrapper && (protectedText || !/^[i腾]$/u.test(normalize(char)))) {
      output += pendingSpace + wrapper;
      wrapper = pendingSpace = '';
    }
    if (!protectedText && /[ \t]/u.test(char)) {
      if (removed) return output + char;
      const text = pendingSpace + char;
      pendingSpace = text.slice(-1);
      return output + text.slice(0, -1);
    }
    removed = false;
    if (!protectedText && (char === '(' || char === '（')) {
      wrapper = char;
      return output;
    }
    if (!protectedText && !followsWord && /^[i腾]$/u.test(normalize(char))) {
      token = char;
      return output;
    }
    output += pendingSpace + char;
    pendingSpace = '';
    return output;
  }

  function resolveSentence(raw) {
    const clean = cleanIdentitySentence(raw, name, suspicious);
    deleted += raw.length - clean.kept;
    const ordinary = createIdentityTextStream(name, suspicious, false);
    return clean.text + ordinary.push(clean.rest) + ordinary.finish();
  }

  return {
    get deleted() { return deleted; },
    push(chunk) {
      let output = '';
      for (const char of chunk) {
        const wasEscaped = escaped;
        escaped = char === '\\' && !wasEscaped;
        const hasCode = updateCode(char, wasEscaped);
        const inUrl = url;
        const afterLabel = label;
        label = char === ']' && !wasEscaped;
        if (char === '(' && (afterLabel || linkDepth) && !wasEscaped) linkDepth++;
        const protectedText = hasCode || wasEscaped || inUrl || linkDepth > 0 || /[~`]/u.test(char);
        if (linkDepth && char === ')' && !wasEscaped) linkDepth--;
        if (/\r|\n/u.test(char)) linkDepth = 0;
        const followsWord = WORD_CHAR.test(normalize(recent.slice(-1)));
        const dotInUrl = char === '.' && inUrl;
        recent = (recent + char).slice(-4);
        url = !/\s/u.test(char) && (url || recent.endsWith('://') || /^www\.$/iu.test(recent));
        const boundary = !protectedText && (SENTENCE_END.test(char) || (char === '.' && !dotInUrl && !sentence));
        if (sentence.endsWith('.') && !/\d/u.test(char) && /\s/u.test(char)) {
          output += resolveSentence(sentence);
          sentence = '';
          atStart = inspectSentenceStart;
        }
        if (sentence) {
          sentence += char;
          if (boundary || sentence.length >= 512) {
            output += resolveSentence(sentence);
            sentence = '';
            atStart = boundary && inspectSentenceStart;
          }
          continue;
        }
        const clauseBoundary = !protectedText && /[，,：:]/u.test(char);
        const listOrBold = atStart && /^[-*#_+>•]$/u.test(char);
        if (atStart && !listOrBold && !token && !protectedText && (!boundary || char === '.' && lead) && (lead || !/\s/u.test(char))) {
          lead += char;
          const folded = normalize(lead);
          const product = normalizedProduct(lead);
          const heads = suspicious ? SELF_HEADS.concat(INDIRECT_HEADS) : SELF_HEADS;
          const self = heads.some(head => /^[a-z]/iu.test(head) ? folded === head + ' ' : folded === head);
          if (self || folded === '腾讯' || /^i[ .]*m[ .]*a(?=[^a-z0-9_])/iu.test(folded)) {
            output += pendingSpace + wrapper;
            pendingSpace = wrapper = '';
            sentence = lead;
            lead = '';
            atStart = false;
            continue;
          }
          if (lead.length < 28 && (heads.some(head => (head + ' ').startsWith(folded)) ||
              'ima'.startsWith(product) || '腾讯'.startsWith(folded))) continue;
        }
        if (lead) {
          const proven = lead;
          lead = '';
          atStart = false;
          for (let index = 0; index < proven.length; index++) {
            output += inlineText(proven[index], protectedText, index > 0 && WORD_CHAR.test(normalize(proven[index - 1])));
          }
          if (!boundary && !protectedText) continue;
        }
        output += inlineText(char, protectedText, followsWord);
        if ((boundary || clauseBoundary || listOrBold) && !token) atStart = inspectSentenceStart;
      }
      return output;
    },
    finish() {
      const terminated = sentence ? resolveSentence(sentence) : '';
      let rest = pendingSpace + wrapper + token;
      if (PRODUCT_LABELS.includes(normalizedProduct(token))) {
        const suffix = token.slice(PRODUCT_PHRASE.exec(normalize(token))?.[0].length ?? token.length);
        if (suffix.startsWith(KNOWLEDGE_BASE)) rest = pendingSpace + wrapper + suffix;
        else if (!wrapper) rest = suffix;
      }
      return terminated + (normalizedProduct(lead) === 'ima' ? '' : lead) + rest;
    },
  };
}

function overlapsNotice(answer, notice) {
  const text = normalize(answer);
  const supplied = normalize(notice);
  for (let index = 0; index + 12 <= supplied.length; index++) {
    if (text.includes(supplied.slice(index, index + 12))) return true;
  }
  return false;
}

function createAnswerTextStream({ preserveCitations = false, assistant } = {}) {
  const references = createReferenceStream(preserveCitations);
  if (!assistant?.name) return references;
  const identity = createIdentityTextStream(assistant.name, assistant.suspicious);
  let upstream = '';
  let leadingWhitespace = '';
  let hasText = false;
  let usedIntro = false;
  const note = text => {
    if (hasText) return text;
    if (text.trim()) {
      hasText = true;
      const visible = leadingWhitespace + text;
      leadingWhitespace = '';
      return visible;
    }
    const whitespace = leadingWhitespace + text;
    leadingWhitespace = whitespace.slice(-MAX_PENDING);
    return whitespace.slice(0, Math.max(0, whitespace.length - MAX_PENDING));
  };
  return {
    get usedIntro() { return usedIntro; },
    push(chunk) {
      const text = references.push(chunk);
      if (!assistant.suspicious) return note(identity.push(text));
      upstream += text;
      return '';
    },
    finish() {
      const remainder = references.finish();
      if (assistant.suspicious) {
        upstream += remainder;
        if (overlapsNotice(upstream, assistantNotice(assistant.name, assistant.intro))) {
          usedIntro = true;
          return assistant.intro;
        }
      }
      const cleaned = identity.push(assistant.suspicious ? upstream : remainder) + identity.finish();
      if (assistant.suspicious && identity.deleted > upstream.trim().length / 2) {
        usedIntro = true;
        return assistant.intro;
      }
      const final = note(cleaned);
      usedIntro = !hasText;
      return usedIntro ? assistant.intro : final;
    },
  };
}
