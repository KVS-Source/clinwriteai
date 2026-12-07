import { describe, it, expect } from 'vitest'
import { templateFileKind } from './routes.js'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

describe('templateFileKind — what the template parser accepts', () => {
  it('accepts a PDF', () => expect(templateFileKind('application/pdf', 'a.pdf')).toBe('pdf'))
  it('accepts a Word file by its type', () => expect(templateFileKind(DOCX, 'a.docx')).toBe('docx'))
  it('accepts a .docx a browser labelled generically', () => {
    for (const t of ['application/octet-stream', 'application/zip', 'application/x-zip-compressed', '']) {
      expect(templateFileKind(t, 'Template.DOCX')).toBe('docx')
    }
  })
  it('refuses anything else, including the old .doc format and a wrong type with a .docx name', () => {
    expect(templateFileKind('application/msword', 'a.doc')).toBeNull()
    expect(templateFileKind('text/plain', 'a.txt')).toBeNull()
    expect(templateFileKind('image/png', 'a.docx')).toBeNull()
    expect(templateFileKind(undefined, undefined)).toBeNull()
  })
})
