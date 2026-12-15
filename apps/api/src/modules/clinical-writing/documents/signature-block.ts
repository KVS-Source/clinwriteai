// The template's own signature block (e.g. the Protocol's "Document approval and version history": Function /
// signatory | Name / title | Signature / date), filled with the recorded e-signatures when a signed copy is
// drawn. The stored text is never changed: the signatures are bound to its hash.
//
// The block's printed rows are functions ("Biostatistics approver | SIGN") the system doesn't record, so a
// signature is never put against one of them: the unfilled rows give way to one row per person who signed.
// A row someone filled in by hand stays as written.

import type { Block, TableCell } from './final-pdf-html.js'
import { isUnsigned, signatureColumns } from './gap-markers.js'

/** `date` goes in the block's own Date column, when it has one. */
export interface BlockSignature { role: string; name: string; signature: string; date?: string }

type Table = Extract<Block, { kind: 'table' }>

type Columns = NonNullable<ReturnType<typeof signatureColumns>>

function columnsOf(table: Table): Columns | null {
  const columns = signatureColumns(table.rows.map(r => r.map(c => c.text)))
  if (!columns) return null
  const [head, ...body] = table.rows.slice(columns.head)
  const plain = [head!, ...body].every(r => r.length === head!.length && r.every(c => c.colSpan === 1 && c.rowSpan === 1))
  return plain && body.length > 0 ? columns : null
}

/** The first table in these blocks that is a signature block still to be filled, with its columns. */
function findBlock(blocks: Block[]): { index: number; table: Table; columns: Columns } | null {
  for (const [index, b] of blocks.entries()) {
    if (b.kind !== 'table') continue
    const columns = columnsOf(b)
    if (columns && b.rows.slice(columns.head + 1).some(r => isUnsigned(r[columns.signature]!.text))) return { index, table: b, columns }
  }
  return null
}

export const hasSignatureBlock = (blocks: Block[]): boolean => findBlock(blocks) !== null

/** The blocks with their signature block filled, and where it is; null when there is none. */
export function fillSignatureBlock(blocks: Block[], signatures: BlockSignature[]): { blocks: Block[]; index: number } | null {
  const found = findBlock(blocks)
  if (!found) return null
  const { index, table, columns } = found
  // A title row above the headings stays where it is.
  const above = table.rows.slice(0, columns.head)
  const [head, ...body] = table.rows.slice(columns.head)
  const kept = body.filter(r => !isUnsigned(r[columns.signature]!.text))
  const signed = signatures.map(s => head!.map((_, i): TableCell => ({
    text: i === columns.role ? s.role : i === columns.name ? s.name : i === columns.signature ? s.signature : i === columns.date ? s.date ?? '' : '',
    bold: false, header: false, colSpan: 1, rowSpan: 1,
  })))
  const filled: Table = { ...table, rows: [...above, head!, ...kept, ...signed] }
  return { blocks: blocks.map((b, i) => (i === index ? filled : b)), index }
}
