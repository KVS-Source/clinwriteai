// Whether a section has content the drafter must keep: the drafter's own rule, copied from
// apps/worker/src/jobs/section-has-content.ts (kept identical; section-has-content.test.ts checks both). AI Debug
// uses it to count the sections a "Draft the empty sections" run would draft. A section someone cleared in the editor
// is saved as an empty paragraph ("<p></p>") and counts as empty; images, tables and the like count as content.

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
