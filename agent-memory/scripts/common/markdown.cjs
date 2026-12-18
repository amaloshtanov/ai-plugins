'use strict';

const yaml = require('./vendor/js-yaml.cjs');

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  return {document: yaml.load(match[1], {schema: yaml.JSON_SCHEMA}), source: match[1]};
}

const hide = content => content.replace(/[^\r\n]/g, ' ');

function withoutFences(text) {
  let fence;
  return text.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return hide(line);
    }
    if (!marker || (marker[1][0] === '`' && marker[2].includes('`'))) return line;
    fence = marker[1];
    return hide(line);
  }).join('\n');
}

function withoutCodeSpans(text) {
  const runs = [...text.matchAll(/`+/g)];
  const next = new Map();
  const closingRuns = Array(runs.length);
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i][0].length;
    closingRuns[i] = next.get(length);
    next.set(length, i);
  }
  const parts = [];
  let offset = 0;
  for (let i = 0; i < runs.length; i++) {
    const opener = runs[i];
    const closing = closingRuns[i];
    if (closing === undefined) continue;
    let before = opener.index;
    while (text[before - 1] === '\\') before--;
    if ((opener.index - before) % 2 !== 0) continue;
    const end = runs[closing].index + runs[closing][0].length;
    parts.push(text.slice(offset, opener.index), hide(text.slice(opener.index, end)));
    offset = end;
    i = closing;
  }
  parts.push(text.slice(offset));
  return parts.join('');
}

// Extract destinations for inline links and reference definitions; titles are not paths.
function destinations(text) {
  text = withoutFences(text).split(/(\n(?:[ \t\r]*\n)+)/).map(withoutCodeSpans).join('');
  const links = [];
  function read(start) {
    while (/\s/.test(text[start] || '') && start < text.length) start++;
    if (text[start] === '<') {
      const end = text.indexOf('>', start + 1);
      return end < 0 ? null : text.slice(start + 1, end);
    }
    let value = '', depth = 0;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length) { value += text[++i]; continue; }
      if (/\s/.test(ch) || (ch === ')' && depth === 0)) break;
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      value += ch;
    }
    return value;
  }
  for (let at = text.indexOf(']('); at >= 0; at = text.indexOf('](', at + 2)) {
    const value = read(at + 2); if (value !== null) links.push(value);
  }
  for (const match of text.matchAll(/^ {0,3}\[[^\]\n]+\]:[ \t]*/gm)) {
    const value = read(match.index + match[0].length); if (value !== null) links.push(value);
  }
  return links;
}
module.exports = {frontmatter, destinations};
