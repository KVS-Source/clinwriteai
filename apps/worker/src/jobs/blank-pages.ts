// Which pages of a PDF are blank: nothing is drawn on them. A page with no text is either blank, a figure, or a scan;
// only the last two are worth sending to the AI as images. A page counts as blank when its content has no image,
// shading, line or filled shape (what a figure or a scan is made of) and its text is under the usual threshold.
// A header, footer or page number alone is still a blank page. Anything doubtful is kept: a page is skipped only
// when it is certain to be empty. The same check is in apps/api (source-inspect uses it for the pre-draft warning).

const PAINT = /(?:^|\s)(?:Do|sh|BI|S|s|f|F|f\*|B|B\*|b|b\*)(?=\s|$)/
/** A page whose content is larger than this is never called blank, whatever its operators look like. */
const MAX_BLANK_CONTENT_BYTES = 4000

/** 0-based indexes of the pages with nothing drawn on them. Empty when the file can't be read. */
export async function blankPageIndexes(bytes: Buffer, textPages: string[], minChars = 20): Promise<number[]> {
  try {
    const { PDFDocument, PDFArray, PDFRawStream, PDFStream, decodePDFRawStream } = await import('pdf-lib')
    const doc = await PDFDocument.load(bytes, { updateMetadata: false })
    const pages = doc.getPages()
    const out: number[] = []
    for (const [i, page] of pages.entries()) {
      if ((textPages[i] ?? '').trim().length >= minChars) continue
      const contents = page.node.Contents()
      const streams = contents instanceof PDFArray
        ? contents.asArray().map(r => doc.context.lookup(r))
        : contents ? [contents] : []
      let total = 0
      let content = ''
      let readable = true
      for (const s of streams) {
        if (!(s instanceof PDFStream)) { readable = false; break }
        const data = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents()
        total += data.length
        content += `${Buffer.from(data).toString('latin1')}\n`
      }
      if (!readable || total > MAX_BLANK_CONTENT_BYTES) continue
      // Strings are text, not operators: drop them before looking for what paints.
      const ops = content.replace(/\((?:\\.|[^\\)])*\)/g, ' ').replace(/<[0-9a-fA-F\s]*>/g, ' ')
      if (!PAINT.test(ops)) out.push(i)
    }
    return out
  } catch {
    return []
  }
}
