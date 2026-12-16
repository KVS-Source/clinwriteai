import { PrismaClient } from '@prisma/client'
import { createHash } from 'node:crypto'
const base = process.env.DATABASE_URL!
// Every write is refused by the database itself.
export const p = new PrismaClient({ datasources: { db: { url: base + (base.includes('?') ? '&' : '?') + 'options=-c%20default_transaction_read_only%3Don' } } }) as any
export const old = (f: string) => import(`${process.argv[2]}/${f}`) as Promise<any>
export const hash = async () => { const h = createHash('sha256'); const r = await p.sectionContent.findMany({ select: { id: true, contentHtml: true, aiFlags: true, lastEditedAt: true }, orderBy: { id: 'asc' } }); const d = await p.document.findMany({ select: { id: true, factSheet: true, updatedAt: true }, orderBy: { id: 'asc' } }); h.update(JSON.stringify([r, d])); return `${r.length} sections, ${d.length} documents, ${h.digest('hex').slice(0, 16)}` }
export async function load() {
  const ups = new Map<string, any>((await p.documentUpload.findMany({ select: { id: true, title: true, fileName: true, contentType: true, extractedText: true, parsedContent: true, sourceCategory: true, projectId: true, status: true, createdAt: true, blobKey: true } })).map((u: any) => [u.id, u]))
  const docs = []
  for (const d of await p.document.findMany({ where: { deletedAt: null }, orderBy: [{ type: 'asc' }, { id: 'asc' }] })) docs.push({ d, rows: await p.sectionContent.findMany({ where: { documentVersionId: d.currentVersionId } }), links: await p.documentSource.findMany({ where: { documentId: d.id } }), project: await p.project.findUnique({ where: { id: d.projectId } }) })
  return { ups, docs }
}
export const tbds = (s: string) => (s.match(/\[\s*TBD\b/gi) ?? []).length
