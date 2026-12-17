// The pieces behind an AI edit of a section: how much the AI may write, whether an answer is complete, numbered blocks,
// and which source text goes along. The routes that use them: section-answer-routes.test.ts.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { isCutOffHtml as workerIsCutOff, whereCutOff as workerWhere } from '../../../../../worker/src/jobs/cut-off.js'
import { EXAMPLE_SOURCES_RULE as WORKER_EXAMPLE_RULE } from '../../../../../worker/src/jobs/source-files.js'
import { answerWarnings, isCutOffHtml, textCutOff, whereCutOff } from './answer-checks.js'
import { higherLimit, outputLimit, timeForRetry, tooLongToRewrite } from './rewrite-limit.js'
import { acceptOnto, applyEdits, changesOf, cleanHtml, numberedHtml, parseBlockAnswer, splitBlocks, type BlockEdit } from './section-blocks.js'
import { askForAnswer, manifestFor, UnusableAnswer, type AnswerRequest } from './section-answer.js'
import { bestPassages, buildSectionSources, citedSourceIds, EXAMPLE_SOURCES_RULE, filesToSend, passagesOf, SOURCE_LIMITS } from './section-sources.js'

const text = (n: number) => 'x'.repeat(n)

describe('the length limit follows the text', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it.each([
    [300, 'selection', 2_000], [3_000, 'selection', 2_287], [2_466, 'section', 4_096], [10_876, 'section', 5_663],
    [26_797, 'section', 12_486], [45_000, 'section', 16_000], [0, 'section', 8_000],
  ] as const)('%i characters (%s) → %i tokens', (chars, kind, limit) => {
    expect(Math.abs(outputLimit(text(chars), kind) - limit)).toBeLessThanOrEqual(2)
  })

  it('a second try doubles the limit up to the maximum, and needs time left', () => {
    expect(higherLimit(4_096)).toBe(8_192)
    expect(higherLimit(12_000)).toBe(16_000)
    expect(higherLimit(16_000)).toBeNull()
    expect(timeForRetry(50_000, 4_096, 8_192)).toBe(true)
    expect(timeForRetry(120_000, 4_096, 8_192)).toBe(false)
  })

  it('says when a text cannot come back in one answer, and takes its numbers from the settings', () => {
    expect(tooLongToRewrite(text(45_000))).toBe(false)
    expect(tooLongToRewrite(text(50_000))).toBe(true)
    vi.stubEnv('AI_REWRITE_MAX_TOKENS', '5000')
    expect(outputLimit(text(26_797), 'section')).toBe(5_000)
    vi.stubEnv('AI_REWRITE_MAX_TOKENS', 'lots')
    expect(outputLimit(text(45_000), 'section')).toBe(16_000)
  })
})

describe('is the answer complete', () => {
  it('judges cut-off text exactly as the first draft does', () => {
    const samples = ['', '<p>Done.</p>', '<p>Stops in the mid', '<table><tr><td>1</td></tr>', '<h3>3.1 Doses</h3><p>Take one tab', '<p>a</p><ul><li>b</li>', '<p>x</p><p', '<p>3.2 Visits</p><p>The vis</p>', 'plain']
    for (const s of samples) {
      expect(isCutOffHtml(s), s).toBe(workerIsCutOff(s))
      expect(whereCutOff(s, '3'), s).toEqual(workerWhere(s, '3'))
    }
  })

  it('a passage may be plain words, but not stop inside a tag', () => {
    expect(textCutOff('20 mg once <strong>daily</strong>', true)).toBe(false)
    expect(textCutOff('20 mg once daily after food', true)).toBe(false)
    expect(textCutOff('20 mg <strong>once', true)).toBe(true)
    expect(textCutOff('<p>20 mg once', true)).toBe(true)
  })

  it('warns about lost text, tables and headings, and about a passage that grew into a section', () => {
    const long = `<h3>Visits</h3><p>${'word '.repeat(100)}</p><table><tr><td>1</td></tr></table>`
    expect(answerWarnings(long, '<p>word word</p>', false).map(w => w.code)).toEqual(['much_shorter', 'lost_table', 'lost_heading'])
    expect(answerWarnings(long, long, false)).toEqual([{ code: 'no_change' }])
    expect(answerWarnings(long, long.replace('word ', 'term '), false)).toEqual([])
    expect(answerWarnings('one sentence', `<p>${'word '.repeat(300)}</p>`, true)).toEqual([{ code: 'much_longer' }])
  })
})

const SECTION = '<h3>3.1 Visits</h3><p>Visit 1 is at Day 0.</p><table class="t"><thead><tr><th>Visit</th><th>Day</th></tr></thead><tbody><tr><td style="color:red">1</td><td>0</td></tr><tr><td>2</td><td>14</td></tr></tbody></table><ul><li>First</li><li>Second</li></ul>'
const BLOCKS = splitBlocks(SECTION)!

describe('numbered blocks', () => {
  it('numbers every block, table row and list item, and the numbers come out again unchanged', () => {
    expect(BLOCKS.map(b => b.id)).toEqual(['1', '2', '3', '3.1', '3.2', '3.3', '4', '4.1', '4.2'])
    expect(numberedHtml(SECTION, BLOCKS).replace(/\n?\[\[[\d.]+\]\]/g, '')).toBe(SECTION)
  })

  it('puts in only the changed blocks; everything else keeps its exact HTML', () => {
    const a = parseBlockAnswer('<<<REPLACE 3.3>>>\n<tr><td>2</td><td>21</td></tr>\n<<<INSERT AFTER 2>>>\n<p>New.</p>\n<<<DELETE 4.1>>>\n<<<END>>>', BLOCKS)
    if (a.kind !== 'edits') throw new Error(a.kind)
    expect(a.complete).toBe(true)
    const out = applyEdits(SECTION, BLOCKS, a.edits)
    expect(out).toBe(SECTION.replace('<tr><td>2</td><td>14</td></tr>', '<tr><td>2</td><td>21</td></tr>').replace('Day 0.</p>', 'Day 0.</p><p>New.</p>').replace('<li>First</li>', ''))
    expect(changesOf(BLOCKS, a.edits)[0]).toEqual({ op: 'replace', id: '3.3', before: '<tr><td>2</td><td>14</td></tr>', after: '<tr><td>2</td><td>21</td></tr>' })
  })

  it.each([
    ['a block that does not exist', '<<<REPLACE 9>>><p>x</p><<<END>>>'],
    ['a paragraph in the place of a row', '<<<REPLACE 3.2>>><p>x</p><<<END>>>'],
    ['the same block twice', '<<<REPLACE 2>>><p>x</p><<<DELETE 2>>><<<END>>>'],
    ['a table together with its row', '<<<REPLACE 3>>><table><tr><td>1</td></tr></table><<<REPLACE 3.2>>><tr><td>1</td></tr><<<END>>>'],
    ['a list left empty', '<<<DELETE 4.1>>><<<DELETE 4.2>>><<<END>>>'],
    ['an empty replacement', '<<<REPLACE 2>>><<<END>>>'],
  ])('refuses %s', (_name, answer) => { expect(parseBlockAnswer(answer, BLOCKS).kind).toBe('invalid') })

  it('reads a complete section, and knows an unfinished answer', () => {
    expect(parseBlockAnswer('<<<FULL>>><p>All of it.</p><<<END>>>', BLOCKS)).toEqual({ kind: 'full', html: '<p>All of it.</p>', complete: true })
    expect(parseBlockAnswer('<<<REPLACE 2>>><p>x</p>', BLOCKS)).toMatchObject({ kind: 'edits', complete: false })
    expect(parseBlockAnswer('<p>Plain</p>', BLOCKS)).toEqual({ kind: 'html', html: '<p>Plain</p>' })
  })

  it('Accept keeps what the author wrote elsewhere, and refuses when the same block changed', () => {
    const edits: BlockEdit[] = [{ op: 'replace', id: '2', html: '<p>Visit 1 is at Day 1.</p>' }]
    const full = applyEdits(SECTION, BLOCKS, edits)
    const elsewhere = SECTION.replace('First', 'First, rewritten').replace('</ul>', '</ul><p>Added later.</p>')
    expect(acceptOnto({ base: SECTION, current: elsewhere, edits, full })).toBe(elsewhere.replace('Day 0.', 'Day 1.'))
    expect(acceptOnto({ base: SECTION, current: SECTION.replace('Day 0.', 'Day 3.'), edits, full })).toBeNull()
    // A whole-section answer: nothing may have changed, though the editor may have tidied the HTML.
    expect(acceptOnto({ base: SECTION, current: elsewhere, edits: null, full })).toBeNull()
    expect(acceptOnto({ base: SECTION, current: SECTION.replace(/<(\/?)t(head|body)>/g, ''), edits: null, full })).toBe(full)
  })

  it('a block written twice in the section is never guessed at', () => {
    const base = '<p>Same.</p><p>Other.</p><p>Same.</p>'
    const edits: BlockEdit[] = [{ op: 'replace', id: '3', html: '<p>New.</p>' }]
    expect(acceptOnto({ base, current: base, edits, full: '' })).toBe('<p>Same.</p><p>Other.</p><p>New.</p>')
    expect(acceptOnto({ base, current: `<p>Added.</p>${base}`, edits, full: '' })).toBeNull()
  })

  it('cleans the AI’s HTML but keeps merged cells, superscripts and links', () => {
    expect(cleanHtml('<p onclick="x" class="y">5<sup>2</sup> <a href="javascript:x">a</a><a href="https://e.org">b</a></p><script>x</script><table><tr><td colspan="2" style="x">1 &lt; 2</td></tr></table>'))
      .toBe('<p>5<sup>2</sup> <a>a</a><a href="https://e.org">b</a></p><table><tbody><tr><td colspan="2">1 &lt; 2</td></tr></tbody></table>')
  })
})

describe('asking', () => {
  type R = { responseText: string; stoppedAtLimit?: boolean }
  const ask = async (replies: R[], over: Partial<AnswerRequest<R>> = {}) => {
    const sent: Array<{ prompt: string; limit: number }> = []
    const run = askForAnswer<R>({
      prompt: 'BLOCKS', fullPrompt: 'FULL', blocks: BLOCKS, canReturnAll: true, content: SECTION, selection: false, sectionNumber: '3', limit: 4_096, callsLeft: 2, tidy: t => t,
      send: async (prompt, limit) => { sent.push({ prompt, limit }); const r = replies[sent.length - 1]; if (!r) throw new Error('too many calls'); return r }, ...over,
    })
    return { sent, got: await run.catch((e: unknown) => e as Error) }
  }
  const GOOD = '<<<REPLACE 2>>><p>New.</p><<<END>>>'

  it('a good answer takes one call', async () => {
    const { sent, got } = await ask([{ responseText: GOOD }])
    expect(sent).toHaveLength(1)
    expect(got).toMatchObject({ calls: 1, answer: { cutOff: false, edits: [{ id: '2' }] } })
  })

  it('a cut-off answer is asked for once more with double the limit', async () => {
    const { sent, got } = await ask([{ responseText: '<<<REPLACE 2>>><p>Ne', stoppedAtLimit: true }, { responseText: GOOD }])
    expect(sent).toEqual([{ prompt: 'BLOCKS', limit: 4_096 }, { prompt: 'BLOCKS', limit: 8_192 }])
    expect(got).toMatchObject({ calls: 2, answer: { cutOff: false, limit: 8_192 } })
  })

  it('still cut off: the part that arrived, marked, and no third call', async () => {
    const cut = { responseText: '<<<FULL>>><h3>3.1 Visits</h3><p>Visit 1 is at', stoppedAtLimit: true }
    const { got } = await ask([cut, cut])
    expect(got).toMatchObject({ calls: 2, answer: { cutOff: true, html: '<h3>3.1 Visits</h3><p>Visit 1 is at</p>', cutOffAt: { subsection: '3.1 Visits', lastWords: '3.1 Visits Visit 1 is at' } } })
  })

  it('cut-off text counts even when the engine does not say so', async () => {
    const { got } = await ask([{ responseText: '<<<FULL>>><p>Visit 1 is' }, { responseText: '<p>Visit 1 is' }])
    expect(got).toMatchObject({ answer: { cutOff: true } })
  })

  it('at the largest limit there is no second call', async () => {
    const { sent, got } = await ask([{ responseText: '<p>Vis', stoppedAtLimit: true }], { limit: 16_000 })
    expect(sent).toHaveLength(1)
    expect(got).toMatchObject({ answer: { cutOff: true } })
  })

  it('blocks that do not fit: asks for the complete section', async () => {
    const { sent, got } = await ask([{ responseText: '<<<REPLACE 99>>><p>x</p><<<END>>>' }, { responseText: SECTION.replace('Day 0', 'Day 1') }])
    expect(sent[1]).toEqual({ prompt: 'FULL', limit: 4_096 })
    expect(got).toMatchObject({ calls: 2, answer: { edits: null, cutOff: false } })
  })

  it('one block without its number is not taken for the whole section', async () => {
    const { sent } = await ask([{ responseText: '<p>New.</p>' }, { responseText: SECTION }], { content: SECTION + `<p>${'word '.repeat(80)}</p>` })
    expect(sent).toHaveLength(2)
  })

  it('an empty answer never empties the section; a passage may be removed', async () => {
    expect((await ask([{ responseText: '' }, { responseText: '<p> </p>' }])).got).toBeInstanceOf(UnusableAnswer)
    expect((await ask([{ responseText: '' }], { blocks: null, selection: true })).got).toMatchObject({ answer: { html: '', cutOff: false } })
  })

  it('two unusable answers: refused', async () => {
    const bad = { responseText: '<<<REPLACE 99>>><p>x</p><<<END>>>' }
    expect((await ask([bad, bad], { fullPrompt: null })).got).toBeInstanceOf(UnusableAnswer)
  })
})

describe('must-preserve', () => {
  it('leaves out a value the instruction names, not a longer one that contains it', () => {
    const m = manifestFor('<p>Take 5 mg and 15 mg daily [3], see Table 2 [4].</p>', 'Change 5 mg to 10 mg and remove [3]')
    expect(m.numbers.map(n => n.raw)).toEqual(['15 mg'])
    expect(m.citationMarkers).toEqual(['[4]'])
  })
})

// ------------------------------------------------------------------------------------------------ sources

const upload = (id: string, extractedText: string, over: object = {}) => ({ id, title: `File ${id}`, fileName: `${id}.docx`, blobKey: id, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', parsedContent: { schemaVersion: 2, pages: [{ text: extractedText }] }, extractedText, ...over })
function db(uploads: ReturnType<typeof upload>[], opts: { roles?: Record<string, string>; references?: string; manual?: string[]; removed?: string[] } = {}) {
  type In = { where: { uploadId?: { in: string[] }; id?: { in: string[] } } }
  return {
    documentSource: { findMany: async ({ where }: In) => uploads.filter(u => !where.uploadId || where.uploadId.in.includes(u.id)).map(u => ({ uploadId: u.id, role: opts.roles?.[u.id] ?? 'evidence' })) },
    documentUpload: { findMany: async ({ where }: In) => uploads.filter(u => where.id!.in.includes(u.id)) },
    sourceReference: { findMany: async () => (opts.manual ?? []).map(id => ({ id: `ref-${id}`, uploadId: id })) },
    sourceReferenceRemoval: { findMany: async () => (opts.removed ?? []).map(id => ({ referenceId: `ref-${id}` })) },
    sectionContent: { findMany: async () => [{ sectionTitle: 'References', contentHtml: opts.references ?? '' }] },
  } as never
}
const noBlob = { get: async () => { throw new Error('gone') } } as never

describe('which files', () => {
  it('attached files only, unless the author asks for the cited ones too; nothing attached: the cited ones', () => {
    expect(filesToSend(['a'], ['b', 'a'], false)).toEqual(['a'])
    expect(filesToSend(['a'], ['b', 'a'], true)).toEqual(['a', 'b'])
    expect(filesToSend([], ['b'], false)).toEqual(['b'])
  })

  it('finds the cited files through the References list, and the author’s own links less the removed ones', async () => {
    const prisma = db([upload('a', 'x'), upload('b', 'x'), upload('c', 'x')], { references: '<ol><li><p>File a</p></li><li><p>File b</p></li></ol>', manual: ['c', 'a'], removed: ['a'] })
    const got = await citedSourceIds(prisma, { documentId: 'd', versionId: 'v', section: { sectionId: 's', sectionNumber: '3', sectionTitle: 'T' }, html: '<p>Fact [2].</p>' })
    expect(got.ids).toEqual(['c', 'b'])
    expect([...got.numbers]).toEqual([[1, 'a'], [2, 'b']])
  })
})

describe('which passages', () => {
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `Storage paragraph ${i} about cartons, labels and shipping to the depot in a cool place.`).join('\n')
  const big = `${filler(700)}\n2.1 Screening procedure\nThe Visit 1 window is Day -14 to Day -1.\n${filler(700)}`

  it('small files go whole', async () => {
    const got = await buildSectionSources(db([upload('a', 'The dose is 5 mg.')]), noBlob, { documentId: 'd', uploadIds: ['a'], numbers: new Map([[4, 'a']]), ask: 'dose', about: '' })
    expect(got.context).toContain('--- [4] File a ---\nThe dose is 5 mg.')
    expect(got.citations).toEqual(['[4]'])
    expect(got.used).toMatchObject([{ uploadId: 'a', how: 'text', places: [], note: null }])
  })

  it('finds the fact deep inside a long file, within the budget', async () => {
    expect(big.indexOf('Visit 1 window')).toBeGreaterThan(SOURCE_LIMITS.totalChars / 2)
    const got = await buildSectionSources(db([upload('a', big), upload('b', filler(300))]), noBlob, { documentId: 'd', uploadIds: ['a', 'b'], numbers: new Map(), ask: 'Add the Visit 1 window', about: 'Study visits' })
    expect(got.context).toContain('The Visit 1 window is Day -14 to Day -1.')
    expect(got.context.length).toBeLessThan(SOURCE_LIMITS.totalChars + 10_000)
    expect(got.used[0]).toMatchObject({ uploadId: 'a', places: ['2.1 Screening procedure'] })
    expect(got.citations).toEqual([])
  })

  it('a passage that does not match is not sent', () => {
    expect(bestPassages(passagesOf(0, [{ page: null, text: filler(50) }]), 'Visit window', '', 60_000)).toEqual([])
  })

  it('an unreadable file and an example are named as such', async () => {
    const got = await buildSectionSources(db([upload('a', ''), upload('e', 'Dose 9 mg')], { roles: { e: 'example' } }), noBlob, { documentId: 'd', uploadIds: ['a', 'e'], numbers: new Map([[1, 'e']]), ask: 'dose', about: '' })
    expect(got.used[0]).toMatchObject({ how: 'unread', note: expect.stringContaining('gone') })
    expect(got.context).toContain('File e (EXAMPLE: structure and wording only, no facts)')
    expect(got.context).toContain(EXAMPLE_SOURCES_RULE)
    expect(got.citations).toEqual([])
  })

  it('no file: the AI is told not to add facts', async () => {
    const got = await buildSectionSources(db([]), noBlob, { documentId: 'd', uploadIds: [], numbers: new Map(), ask: '', about: '' })
    expect(got.context).toMatch(/no source document is attached/)
  })

  it('uses the first draft’s rule for examples', () => { expect(EXAMPLE_SOURCES_RULE).toBe(WORKER_EXAMPLE_RULE) })
})
