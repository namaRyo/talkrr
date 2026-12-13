// URL の直後に日本語が続いても巻き込まないよう、URL に使える文字だけを拾う
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;

/** 文章を { text } と { text, href } の並びに分ける */
export function linkify(text) {
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    // 文末の句読点や、対になっていない閉じかっこは URL に含めない
    for (;;) {
      const c = url.at(-1);
      const unbalanced = (c === ")" && url.split(")").length > url.split("(").length) ||
        (c === "]" && url.split("]").length > url.split("[").length);
      if (!/[.,;:!?']/.test(c) && !unbalanced) break;
      url = url.slice(0, -1);
    }
    let href;
    try { href = new URL(url).href; } catch { continue; }
    if (m.index > last) parts.push({ text: text.slice(last, m.index) });
    parts.push({ text: url, href });
    last = m.index + url.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
