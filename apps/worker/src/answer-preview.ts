/**
 * Read only a top-level summary value. Incomplete JSON escapes, source IDs and
 * high surrogates wait for the next packet. Final reports use the strict parser.
 */
export function answerPreview(raw: string) {
  const prefix = /^\s*\{\s*(?:"title"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?"summary"\s*:\s*"/u.exec(raw);
  if (!prefix) return "";
  let i = prefix[0].length;
  while (i < raw.length && raw[i] !== '"') {
    if (raw[i] === "\\") {
      const width = raw[i + 1] === "u" ? 6 : 2;
      if (i + width > raw.length) break;
      i += width;
    } else i++;
  }
  try {
    const value: string = JSON.parse('"' + raw.slice(prefix[0].length, i) + '"');
    return value
      .replace(/\[source:[^\]]*\]/gi, "")
      .replace(/\[[^\]]*$/u, "")
      .replace(/\p{Cc}/gu, (character) => (character === "\n" || character === "\t" ? character : ""))
      .replace(/[\uD800-\uDBFF]$/, "");
  } catch {
    return "";
  }
}
