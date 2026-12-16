// Finding the source that lists a published work in the document's References (reference-links.ts), and its route.

import Fastify from 'fastify'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { linkReferences } from './reference-links.js'
import { documentsReferencesRoutes } from './references-routes.js'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const parse = (...pages: string[]) => ({ schemaVersion: 2, pages: pages.map((text, i) => ({ pageNumber: i + 1, text })) })
const DIGEST = parse([
  'Protocol §16 References',
  'Tripathi KD. Essentials of Medical Pharmacology 3rd ed. Pg 864.',
  'Nadler SF, Weingand K, Kruse RJ. The physiologic basis and clinical applications of cryotherapy and thermotherapy',
  'for the pain practitioner. *Pain Physician* 7(3):395-9.',
  "Ammer K. Low muscular activity of the lower leg in patients with a painful ankle. *Thermol. Osterr.* 5; 103–7.",
  "Harrison's Principles of Internal Medicine, Chapter 16. Fever and Hypertension.",
].join('\n'))
const source = (uploadId: string, parsedContent: unknown, over = {}) => ({ uploadId, contentType: DOCX, parsedContent, extractedText: null, ...over })
const SOURCES = [source('brief', parse('Study brief. Balm for pain.')), source('digest', DIGEST)]
const where = (entry: string, sources = SOURCES) => linkReferences([entry], sources)[0]?.uploadId

describe('linkReferences', () => {
  it('finds an entry copied from a source, across line breaks and with small spacing changes', () => {
    expect(where('Nadler SF, Weingand K, Kruse RJ. The physiologic basis and clinical applications of cryotherapy and thermotherapy for the pain practitioner. Pain Physician 7(3):395-9.')).toBe('digest')
    expect(where("Ammer K. Low muscular activity of the lower leg in patients with a painful ankle. *Thermol. Osterr.* 5; 103–7. Harrison's Principles of Internal Medicine , Chapter 16.")).toBe('digest')
  })

  it('finds an entry an author typed in another style, by its title', () => {
    const [hit] = linkReferences(['Nadler S, et al. The physiologic basis and clinical applications of cryotherapy and thermotherapy for the pain practitioner. Pain Physician. 2004;7:395–399.'], SOURCES)
    expect(hit).toMatchObject({ uploadId: 'digest', page: null, quote: expect.stringContaining('The physiologic basis') })
  })

  it('a PDF: the page of its reference list, not an earlier mention', () => {
    const entry = 'Lahiri BB, Bagavathiappan S. Medical applications of infrared thermography: A review.'
    const pdf = source('pdf', parse(entry, 'body', `References\n${entry}`), { contentType: 'application/pdf' })
    expect(linkReferences([entry], [pdf])).toEqual([{ entry, uploadId: 'pdf', page: 3, quote: entry }])
  })

  it('uses the plain text of an upload with no stored parse', () => {
    expect(where('Tripathi KD. Essentials of Medical Pharmacology 3rd ed.', [source('old', null, { extractedText: 'x Tripathi KD. Essentials of Medical Pharmacology 3rd ed. Pg 864.' })])).toBe('old')
  })

  it('nothing for a work no source lists, a short entry, or a sentence', () => {
    for (const e of ['Smith J. A completely different paper about something else entirely. Lancet 2020.', 'Balm for pain', 'No references are cited in this document.']) expect(where(e)).toBeUndefined()
  })
})

describe('POST /documents/:id/reference-links', () => {
  beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A,B,C,D,E' })
  async function post(entries: unknown, digestRole = 'evidence', id = 'DOC-1') {
    const app = Fastify()
    app.decorate('prisma', {
      project: { findUnique: async () => ({ status: 'ongoing' }) },
      crmAttendee: { findMany: async () => [] },
      document: {
        count: async () => (id === 'DOC-1' ? 1 : 0), findFirst: async () => null,
        findUnique: async () => (id === 'DOC-1' ? { id, projectId: 'p', deletedAt: null } : null),
      },
      documentRaci: { findFirst: async () => ({ id: 'raci-c' }) },
      documentSource: { findMany: async () => [{ uploadId: 'digest', role: digestRole }] },
      documentUpload: { findMany: async () => [{ id: 'digest', contentType: DOCX, parsedContent: DIGEST, extractedText: null }] },
    } as never)
    app.decorateRequest('user', null)
    app.addHook('onRequest', async (req) => {
      (req as unknown as { user: AuthenticatedUser }).user = { id: 'viewer', email: 'v@x.io', role: 'clinical-writer', modules: ['A'], tenantId: null }
    })
    await app.register(documentsReferencesRoutes, { prefix: '/documents' })
    return app.inject({ method: 'POST', url: `/documents/${id}/reference-links`, payload: { entries } })
  }
  const TRIPATHI = 'Tripathi KD. Essentials of Medical Pharmacology 3rd ed. Pg 864.'

  it('returns the source that lists each entry, leaving out the ones not found', async () => {
    const res = await post([TRIPATHI, 'Smith J. A paper that nobody in this project has ever listed.'])
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ items: [{ entry: TRIPATHI, uploadId: 'digest', page: null, quote: TRIPATHI }] })
  })
  it('does not look in example sources', async () => { expect((await post([TRIPATHI], 'example')).json()).toEqual({ items: [] }) })
  it('rejects a bad body and an unknown document', async () => {
    expect((await post('x')).statusCode).toBe(400)
    expect((await post([TRIPATHI], 'evidence', 'nope')).statusCode).toBe(404)
  })
})
