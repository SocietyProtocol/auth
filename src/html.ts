const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
/** Invisible characters that change how the text around them reads. */
const HIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

export class Html {
  text: string;
  constructor(text: string) {
    this.text = text;
  }
}
type Value = Html | string | number | null | undefined | false | Html[];

export const visible = (text: string) => text.replace(HIDDEN, '\ufffd');
/** The same for JSON, where the text must keep its meaning. */
export const visibleJson = (json: string) =>
  json.replace(HIDDEN, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function show(value: Value): string {
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(show).join('');
  if (value === null || value === undefined || value === false) return '';
  return visible(String(value)).replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/** Escapes every value that is not itself made with `html`. */
export const html = (parts: TemplateStringsArray, ...values: Value[]) =>
  new Html(String.raw({ raw: parts }, ...values.map(show)));
