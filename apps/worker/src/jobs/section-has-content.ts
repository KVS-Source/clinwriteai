// Whether a section has content the drafter must keep. A section someone cleared in the editor is saved as an empty
// paragraph ("<p></p>"), not as nothing; it used to count as "has text", so it looked empty on screen but was never
// drafted. Visible text counts, and so do images, tables, rules and embedded figures with no text of their own.
// The API's AI Debug panel counts empty sections with the same rule: apps/api/.../documents/section-has-content.ts
// (kept identical; section-has-content.test.ts checks both).

const NON_TEXT_CONTENT = /<(img|table|hr|svg|iframe|object|embed|video|audio|canvas|math)\b/i

export function sectionHasContent(html: string | null | undefined): boolean {
  if (!html) return false
  if (NON_TEXT_CONTENT.test(html)) return true
  const text = html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;|&#xa0;|\u00a0|\u200b|\ufeff/gi, ' ')
    .trim()
  return text.length > 0
}
