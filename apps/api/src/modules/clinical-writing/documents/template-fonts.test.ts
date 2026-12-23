// The template's fonts as the Editor, Reviewer View and Final Document get them (GET /documents/:id/template-format):
// spec.format.fonts, cleaned so only a plain font name can reach the page's CSS.

import { describe, expect, it } from 'vitest'
import { templateFontsOf } from './routes.js'

describe('templateFontsOf', () => {
  it('reads the body and heading fonts the template sets', () => {
    expect(templateFontsOf({ format: { fonts: { body: 'Times New Roman', heading: 'Aptos Display' } } }))
      .toEqual({ body: 'Times New Roman', heading: 'Aptos Display' })
  })

  it('is null where the template names no font, or has no spec', () => {
    expect(templateFontsOf({ format: { fonts: { body: 'Arial' } } })).toEqual({ body: 'Arial', heading: null })
    expect(templateFontsOf({ format: {} })).toEqual({ body: null, heading: null })
    expect(templateFontsOf(null)).toEqual({ body: null, heading: null })
  })

  it('refuses anything that is not a plain font name, so nothing else reaches the CSS', () => {
    expect(templateFontsOf({ format: { fonts: { body: 'Arial"; background: url(x)', heading: 42 } } }))
      .toEqual({ body: null, heading: null })
    expect(templateFontsOf({ format: { fonts: { body: '  Calibri  ', heading: '' } } })).toEqual({ body: 'Calibri', heading: null })
  })
})
