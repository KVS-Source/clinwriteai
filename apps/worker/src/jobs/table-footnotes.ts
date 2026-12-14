// The drafter sometimes puts a table's footnotes in its footer (<tfoot>), where they show as one wide bordered row.
// Move them to paragraphs straight below the table, as the template asks.

const TABLE = /<table\b[^>]*>(?:(?!<\/?table\b)[\s\S])*?<\/table>/gi
const TFOOT = /\s*<tfoot\b[^>]*>([\s\S]*?)<\/tfoot>/i
const ROW   = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
const CELL  = /<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi

/**
 * A footer is moved only when each of its rows is a single cell, which is what a note looks like. A footer row with
 * several cells (totals, for example) is table data and stays where it is.
 */
export function moveTableFootnotesBelow(html: string): string {
  return html.replace(TABLE, table => {
    const foot = table.match(TFOOT)
    if (!foot) return table
    const rows = [...foot[1]!.matchAll(ROW)].map(row => [...row[1]!.matchAll(CELL)].map(cell => cell[2]!.trim()))
    if (!rows.length || rows.some(cells => cells.length !== 1)) return table
    const notes = rows
      .map(cells => cells[0]!)
      .filter(Boolean)
      .map(note => (/^<(p|ul|ol)\b/i.test(note) ? note : `<p>${note}</p>`))
    return [table.replace(TFOOT, ''), ...notes].join('\n')
  })
}
