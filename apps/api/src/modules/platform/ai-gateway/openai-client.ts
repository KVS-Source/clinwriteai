// OpenAILlmClient — real OpenAI SDK wrapper. Picked up by the gateway's
// createLlmClient() factory when the requested model id starts with
// `gpt-` AND `OPENAI_API_KEY` is set; otherwise the gateway falls back
// to the stub.
//
// Vision: GPT-4o-class models accept image_url blocks inside the user
// message's content array. We base64 the image bytes into a data URL
// so no public hosting is needed.
//
// Document (PDF) support: Chat Completions now accepts inline PDFs via
// `type: 'file'` content blocks with `file_data: 'data:application/pdf;base64,...'`.
// No Files API upload needed, no state (threads/runs). One call like
// Anthropic. GPT-4o reads text + images in the PDF natively.
//
// Added engines (Admin Panel -> AI engine -> Add engine: Mistral, DeepSeek, Groq, a self-hosted model …) speak the
// same format at their own address (baseURL). Most of them can't read a PDF, so with readsPdf: false each PDF is sent
// as its text, page by page; a page with no text (a scan, a figure) is named as such.

import type { ChatDocument, ChatImage, LlmClient } from './service.js'

// OpenAI vision caps — base64-encoded PNG/JPEG/GIF/WebP, each ≤ 20MB
// per OpenAI's docs (as of GPT-4o).
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

// OpenAI inline PDF cap — the Chat Completions file_data field accepts
// up to 20MB per file (same ceiling as images; informed by the SDK's
// request size limits). Oversize PDFs get dropped with an inline note.
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024

const ALLOWED_IMAGE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
])

const ALLOWED_DOCUMENT_TYPES = new Set([
  'application/pdf',
])

export interface OpenAICompatibleOptions {
  /** Another engine's address (an added engine); omitted = OpenAI. */
  baseURL?:  string
  /** false: send each PDF as its text (engines that can't read PDFs). Default true. */
  readsPdf?: boolean
  /** The engine's name, for messages. */
  label?:    string
}

/** A PDF as text, page by page, for an engine that can't read PDFs. */
export async function pdfAsText(title: string, bytes: Buffer): Promise<string> {
  const { PDFParse } = await import('pdf-parse')
  const parser = new PDFParse({ data: new Uint8Array(bytes) })
  try {
    const pages = (await parser.getText({ pageJoiner: '' })).pages.map(p => p.text.trim())
    const body = pages.map((p, n) => `[Page ${n + 1}]\n${p.length >= 20 ? p : '(no readable text on this page: a scan or a figure)'}`).join('\n\n')
    return `<document title="${title.replace(/"/g, "'")}">\n${body}\n</document>`
  } finally {
    await parser.destroy()
  }
}

export class OpenAILlmClient implements LlmClient {
  constructor(
    private readonly apiKey: string,
    private readonly defaultModel = 'gpt-4o',
    private readonly opts: OpenAICompatibleOptions = {},
  ) {
    // A self-hosted engine may need no key; OpenAI itself always does.
    if (!apiKey && !opts.baseURL) throw new Error('OpenAILlmClient requires an API key')
  }

  async send(args: {
    model: string
    prompt: string
    maxOutputTokens?: number
    images?: ChatImage[]
    documents?: ChatDocument[]
  }) {
    const { default: OpenAI } = await import('openai').catch(() => {
      throw new Error('OPENAI_API_KEY is set but the openai package is not installed. Run `npm i openai` in apps/api.')
    })
    // The SDK insists on a key; a keyless self-hosted engine ignores this one.
    const client = new OpenAI({ apiKey: this.apiKey || 'not-needed', ...(this.opts.baseURL && { baseURL: this.opts.baseURL }) })
    const readsPdf = this.opts.readsPdf !== false

    const validImages = (args.images ?? []).filter(img =>
      ALLOWED_IMAGE_TYPES.has(img.mediaType.toLowerCase()) &&
      img.data.length > 0 &&
      img.data.length <= MAX_IMAGE_BYTES,
    )
    const skippedImages = (args.images ?? []).length - validImages.length

    const validDocs = (args.documents ?? []).filter(doc =>
      ALLOWED_DOCUMENT_TYPES.has(doc.mediaType.toLowerCase()) &&
      doc.data.length > 0 &&
      doc.data.length <= MAX_DOCUMENT_BYTES,
    )
    const skippedDocs = (args.documents ?? []).length - validDocs.length
    // An engine that can't read PDFs gets their text instead.
    const docTexts = readsPdf ? [] : await Promise.all(validDocs.map((doc, i) =>
      pdfAsText(doc.label ?? `attachment-${i + 1}.pdf`, doc.data).catch(() => `<document title="${doc.label ?? `attachment-${i + 1}.pdf`}">(this PDF's text could not be read)</document>`)))
    const pdfDocs = readsPdf ? validDocs : []

    const skipNotes: string[] = []
    if (skippedImages > 0) {
      skipNotes.push(`${skippedImages} image(s) were dropped (over 20MB or unsupported format)`)
    }
    if (skippedDocs > 0) {
      skipNotes.push(`${skippedDocs} PDF document(s) were dropped (over 20MB or unsupported format)`)
    }
    const skipNote = skipNotes.length > 0 ? `\n\n[Note: ${skipNotes.join('. ')}.]` : ''

    // Build content: text-only → single string. With attachments → multi-
    // part array. Order: files, then images, then text — same convention
    // as the Anthropic client (attachments first so the model sees them
    // before reading the instruction).
    const prompt = docTexts.length > 0 ? `${docTexts.join('\n\n')}\n\n${args.prompt}` : args.prompt
    const hasAttachments = validImages.length > 0 || pdfDocs.length > 0
    const content = !hasAttachments
      ? (prompt + skipNote)
      : [
          ...pdfDocs.map((doc, i) => ({
            type: 'file' as const,
            file: {
              filename: doc.label ?? `attachment-${i + 1}.pdf`,
              file_data: `data:application/pdf;base64,${doc.data.toString('base64')}`,
            },
          })),
          ...validImages.map(img => ({
            type: 'image_url' as const,
            image_url: {
              url: `data:${img.mediaType.toLowerCase()};base64,${img.data.toString('base64')}`,
            },
          })),
          { type: 'text' as const, text: prompt + skipNote },
        ]

    // An added engine's model id carries the engine ('ai-mistral::mistral-large-latest'); the engine knows only the name.
    const model = args.model || this.defaultModel
    const response = await client.chat.completions.create({
      model: model.includes('::') ? model.slice(model.indexOf('::') + 2) : model,
      // max_completion_tokens, not max_tokens: OpenAI's reasoning models (o-series, GPT-5) reject max_tokens.
      max_completion_tokens: args.maxOutputTokens ?? 4096,
      messages: [{ role: 'user', content: content as never }],
    })

    const responseText = response.choices[0]?.message?.content ?? ''
    const usage = response.usage ?? { prompt_tokens: 0, completion_tokens: 0 }

    return {
      responseText,
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens,
    }
  }
}

/** Factory — returns an OpenAILlmClient when OPENAI_API_KEY is set, else null. */
export function createOpenAIClientFromEnv(): OpenAILlmClient | null {
  const key = process.env.OPENAI_API_KEY?.trim()
  if (!key) return null
  const model = process.env.OPENAI_DEFAULT_MODEL?.trim() || 'gpt-4o'
  return new OpenAILlmClient(key, model)
}
