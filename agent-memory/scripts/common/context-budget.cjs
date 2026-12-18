'use strict';

function shorten(text, limit, suffix) {
  if (text.length <= limit) return text;
  const budget = limit - suffix.length;
  if (budget <= 0) return null;
  const newline = text.lastIndexOf('\n', budget);
  let end = newline > 0 ? newline : budget;
  if (end === budget && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, end) + suffix;
}

module.exports = {shorten};
