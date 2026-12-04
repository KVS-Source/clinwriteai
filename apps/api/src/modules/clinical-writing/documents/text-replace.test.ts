import { describe, expect, it } from 'vitest'
import { countInText, replaceInText } from './text-replace.js'

const table = '<table class="data"><tbody><tr><td><strong>Dose</strong></td><td>10 mg</td></tr></tbody></table>'

describe('text replace: visible text only', () => {
  it('never touches tags or attributes', () => {
    for (const word of ['td', 'tr', 'strong', 'table', 'class', 'data', 'tbody']) {
      expect(countInText(table, word, false)).toBe(0)
      expect(replaceInText(table, word, 'X', false)).toEqual({ html: table, count: 0 })
    }
  })

  it('replaces the word when it is in the text', () => {
    const html = '<p>The td value and <em class="td">td</em>.</p>'
    expect(replaceInText(html, 'td', 'TD', false)).toEqual({ html: '<p>The TD value and <em class="td">TD</em>.</p>', count: 2 })
  })

  it('follows the Case setting', () => {
    const html = '<p>Protocol protocol PROTOCOL</p>'
    expect(countInText(html, 'protocol', false)).toBe(3)
    expect(countInText(html, 'protocol', true)).toBe(1)
    expect(replaceInText(html, 'protocol', 'study', true).html).toBe('<p>Protocol study PROTOCOL</p>')
    expect(replaceInText(html, 'protocol', 'study', false).html).toBe('<p>study study study</p>')
  })

  it('reads entities as the characters they stand for', () => {
    expect(replaceInText('<p>R&amp;D and R&D</p>', 'R&D', 'Research', false)).toEqual({ html: '<p>Research and Research</p>', count: 2 })
    expect(replaceInText('<p>Phase&nbsp;III</p>', 'Phase III', 'Phase 3', false).html).toBe('<p>Phase 3</p>')
    expect(countInText('<p>5 &lt; 10</p>', '5 < 10', false)).toBe(1)
    expect(countInText('<p>&#8220;quoted&#8221;</p>', '“quoted”', false)).toBe(1)
  })

  it('leaves everything it did not match byte-for-byte', () => {
    const html = '<p>Sponsor&rsquo;s name &amp; dose:&nbsp;10&#160;mg &unknown; <a href="x?a=1&b=2" title="a>b">link</a></p>'
    expect(replaceInText(html, 'dose', 'Dose', true).html).toBe(html.replace('dose', 'Dose'))
  })

  it('does not match across formatting', () => {
    const html = '<p>Phase <strong>III</strong> study</p>'
    expect(countInText(html, 'Phase III', false)).toBe(0)
    expect(replaceInText(html, 'Phase III', 'X', false)).toEqual({ html, count: 0 })
  })

  it('lets any run of spaces in the search match any whitespace', () => {
    expect(countInText('<p>double  blind and double\nblind</p>', 'double blind', false)).toBe(2)
  })

  it('treats the replacement as plain text', () => {
    expect(replaceInText('<p>value</p>', 'value', '<b>&$1 $&</b>', false).html).toBe('<p>&lt;b&gt;&amp;$1 $&amp;&lt;/b&gt;</p>')
  })

  it('takes regex characters in the search literally', () => {
    expect(replaceInText('<p>Dose (mg) and Dose mg</p>', 'Dose (mg)', 'X', false).html).toBe('<p>X and Dose mg</p>')
    expect(countInText('<p>a.b axb</p>', 'a.b', false)).toBe(1)
  })

  it('ignores comments and an empty search', () => {
    expect(countInText('<!-- td protocol --><p>protocol</p>', 'protocol', false)).toBe(1)
    expect(replaceInText('<p>x</p>', '   ', 'y', false)).toEqual({ html: '<p>x</p>', count: 0 })
  })
})
