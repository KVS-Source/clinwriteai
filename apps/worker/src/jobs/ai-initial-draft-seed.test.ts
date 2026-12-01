// A section that still holds the template's starting text (title page, approval table, list-of-tables note) is not a
// writer's edit: with a build plan it is drafted, and the drafter is given that text as the layout to fill.

import { describe, expect, it } from 'vitest'
import { holdsTemplateSeed, templateSeedBlock } from './ai-initial-draft.js'

const SEED = '<p>The list of tables, figures and appendices is generated automatically from their captions and headings when the document is exported.</p>'
const sec = { seedContent: true, defaultContentHtml: SEED }

describe('template starting text', () => {
  it('is recognised, whatever the whitespace', () => {
    expect(holdsTemplateSeed(sec, SEED)).toBe(true)
    expect(holdsTemplateSeed(sec, `\n  ${SEED.replace('</p>', ' </p>')}\n`)).toBe(true)
  })
  it('a writer edit, an empty section, or a section without seeded content is not', () => {
    expect(holdsTemplateSeed(sec, SEED.replace('automatically', 'by hand'))).toBe(false)
    expect(holdsTemplateSeed(sec, '')).toBe(false)
    expect(holdsTemplateSeed({ defaultContentHtml: SEED }, SEED)).toBe(false)
  })
  it('the drafter is told to keep its layout and replace its prompts and notes', () => {
    const block = templateSeedBlock(SEED)
    expect(block).toContain('Keep its layout')
    expect(block).toContain(SEED)
  })
})
