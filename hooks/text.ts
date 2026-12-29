/** Text without a terminal's colors and titles, its line ends and tabs made plain. */
export function uncolored(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\t/g, '  ')
  )
}

/** Text without what does not print; line breaks stay. */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, '')
}

export function cut(text: string, max: number): string {
  // Half of a pair, as an emoji cut in two leaves, does not print.
  return text.length > max ? `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '')}…` : text
}

/** Printable text with its line breaks, cut to `maxLines` lines and `maxLetters` characters. */
export function block(value: unknown, maxLetters: number, maxLines: number): string {
  // What is far past the bound is not worth cleaning: a result can be megabytes.
  const text = printable(uncolored(String(value ?? '').slice(0, maxLetters * 2)))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const lines = text.split('\n')

  return cut(lines.length > maxLines ? `${lines.slice(0, maxLines).join('\n')}\n…` : text, maxLetters)
}
