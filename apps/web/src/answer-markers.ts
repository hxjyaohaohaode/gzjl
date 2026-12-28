// Some providers output a bracketed UUID with whitespace and no prefix.
// Only repair the spelling. CitedText independently checks that the exact ID
// exists in the current, authorized report before making it clickable.
export function canonicalMarkers(text: string): string {
  return text.replace(/\[([^\]\n]{1,90})\]/gu, (raw, value: string) => {
    const id = value.replace(/\s+/gu, "").replace(/^source:/i, "");
    return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) ? "[source:" + id.toLowerCase() + "]" : raw;
  });
}

export function streamingText(text: string) {
  return canonicalMarkers(text)
    .replace(/\[source:[^\]]*\]/gi, "")
    .replace(/\[[^\]]*$/u, "");
}

/** Keep adjacent references together and end a paragraph after a cited
 * sentence, even when the provider does not insert a space in Chinese. */
export function answerParagraphs(text: string): string[] {
  const normalized = canonicalMarkers(text)
    .replace(/(\[source:[\da-f-]{36}\])[ \t]*([。！？；])(?=[^\s[。！？；，、”’）)])/giu, "$1$2\n\n")
    .replace(/(\[source:[\da-f-]{36}\])[ \t]+(?=[^\s[。！？；，、,.:;!?）)])/giu, "$1\n\n");
  return normalized
    .split(/\r?\n(?:[ \t]*\r?\n)+/u)
    .map((p) => p.trim())
    .filter(Boolean);
}
