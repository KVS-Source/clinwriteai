// A drafted section must not open with its own number and title: the screen and exports already print them.

import { describe, expect, it } from 'vitest'
import { stripOwnHeading } from '../../../../../worker/src/jobs/strip-own-heading.js'

const strip = (html: string) => stripOwnHeading(html, '11.4', 'Protocol Amendments and Deviations')

describe('stripOwnHeading', () => {
  it('removes the opening heading and keeps numbered sub-headings', () => {
    expect(strip('<h2>11.4 Protocol Amendments and Deviations</h2>\n\n<h3>11.4.1 Protocol Amendments</h3>\n<p>Text.</p>'))
      .toBe('<h3>11.4.1 Protocol Amendments</h3>\n<p>Text.</p>')
  })

  it('matches without the number, with markup, punctuation or a repeat', () => {
    for (const heading of [
      '<h1>Protocol Amendments and Deviations</h1>',
      '<h2 class="x"><strong>11.4. Protocol Amendments and Deviations:</strong></h2>',
      '<p><strong>Section 11.4 &ndash; Protocol Amendments and Deviations</strong></p>',
      '<h1>11.4 Protocol Amendments and Deviations</h1><h2>11.4 PROTOCOL AMENDMENTS AND DEVIATIONS</h2>',
    ]) expect(strip(`${heading}<p>Text.</p>`)).toBe('<p>Text.</p>')
  })

  it('handles entities and dashes in the title', () => {
    expect(stripOwnHeading('<h2>2.3 Benefit&#8211;Risk &amp; Safety</h2><p>Text.</p>', '2.3', 'Benefit–Risk & Safety')).toBe('<p>Text.</p>')
    expect(stripOwnHeading('<h2>i Title page</h2><p>Text.</p>', 'i', 'Title page')).toBe('<p>Text.</p>')
  })

  it('leaves other openings alone', () => {
    for (const html of [
      '<h3>11.4.1 Protocol Amendments</h3><p>Text.</p>',
      '<p>Protocol Amendments and Deviations are recorded by the sponsor.</p>',
      '<p>Text.</p><h2>11.4 Protocol Amendments and Deviations</h2>',
      '<h2>11.5 Protocol Amendments and Deviations log</h2><p>Text.</p>',
    ]) expect(strip(html)).toBe(html)
  })

  it('keeps the content when the heading is all there is', () => {
    const only = '<h2>11.4 Protocol Amendments and Deviations</h2>'
    expect(strip(only)).toBe(only)
  })
})
