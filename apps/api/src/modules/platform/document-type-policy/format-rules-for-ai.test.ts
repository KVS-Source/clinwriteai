// The AI gets a template's format rules without fonts, sizes, colours, spacing or table styling (2026-12-23): it only
// writes the text, and how it looks comes from the template's fonts and the screens. Checked against every section of
// the real protocol template, on both the API and the worker side.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { renderSectionTemplateNL, withoutVisualFormatting } from './resolve.js'
import { renderSectionTemplateNL as workerRender, withoutVisualFormatting as workerStrip } from '../../../../../worker/src/jobs/policy-prompt.js'

const template = JSON.parse(readFileSync(new URL('../../../../prisma/seeds/protocol-ich-m11.template.json', import.meta.url), 'utf8')) as {
  sections: Array<{ id: string; formatRules: string }>
}

describe('format rules as the AI gets them', () => {
  it('leave out every font, size, colour, spacing and table style in the protocol template, and keep the rest', () => {
    for (const s of template.sections) {
      const out = withoutVisualFormatting(s.formatRules)
      expect(out, s.id).not.toMatch(/Aptos|\d\s*pt\b|#[0-9A-F]{6}|line spacing|table style|Body text:/i)
      // What to write, the markers and the table columns are still there.
      for (const line of s.formatRules.split('\n').filter(l => /^(What to write:|Where a fact is not yet known|Do not copy)/.test(l))) {
        expect(out, s.id).toContain(line)
      }
      expect(workerStrip(s.formatRules), s.id).toBe(out)
      expect(workerRender(s.formatRules, s.id), s.id).toBe(renderSectionTemplateNL(s.formatRules, s.id))
    }
  })

  it('a heading keeps its level and a table its columns; only the looks go', () => {
    expect(withoutVisualFormatting('Heading: "1.2 Schema" in Heading 2 (Aptos Display 10 pt, bold, colour #1C5A80, 10 pt space before, kept with the text that follows). The number is typed as part of the heading text.'))
      .toBe('Heading: "1.2 Schema" in Heading 2. The number is typed as part of the heading text.')
    expect(withoutVisualFormatting('Table "Version history": use a table with the columns Version, Date, Summary of changes. Format it with table style "Light Shading Accent 1": centred, header row in bold.'))
      .toBe('Table "Version history": use a table with the columns Version, Date, Summary of changes.')
    expect(withoutVisualFormatting('Title page: the title "CLINICAL STUDY PROTOCOL" in the Title style (Aptos Display 20 pt, bold, colour #143453), with a thin bottom border in #4F81BD.\nUnder it, in Aptos 9 pt, the line "ICH M11-aligned working template".'))
      .toBe('Title page: the title "CLINICAL STUDY PROTOCOL" in the Title style.\nUnder it, the line "ICH M11-aligned working template".')
  })

  it('rules with nothing but looks give no block at all', () => {
    expect(renderSectionTemplateNL('Body text: Aptos 9 pt, line spacing 1.15, 10 pt space after each paragraph.', 's1')).toBe('')
  })
})
