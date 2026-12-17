// Mailer — nodemailer SMTP wrapper (Phase A, 2026-11-02).
//
// Decorated on the Fastify instance as `app.mailer`. Three implementations
// live behind a single interface:
//
//   • DB mode     — ExternalApiCredential row (apiId='smtp') carries
//                   host/user/password + a notes JSON of
//                   {port, secure, from}. Entered through Settings →
//                   External APIs → Email SMTP → Configure. Wins over env
//                   so the IT admin can rotate creds without restarting.
//   • SMTP mode   — SMTP_HOST + SMTP_USER + SMTP_PASS env vars all set
//                   → fallback to env-driven transport.
//   • Log mode    — neither configured → noop transport that writes the
//                   message to pino.info. Lets local dev + CI exercise
//                   the password-reset flow end-to-end without a real
//                   relay, with the reset link visible in the API log.
//
// The transport is re-built lazily on each send + cached for a short TTL
// (CRED_CACHE_MS) so a saved credential takes effect within ~30 seconds
// without the admin having to restart the API service.

import nodemailer, { type Transporter } from 'nodemailer'
import type { FastifyBaseLogger } from 'fastify'
import type { PrismaClient } from '@prisma/client'
import fp from 'fastify-plugin'
import type { Env } from '../config/env.js'

export interface MailMessage {
  to:      string
  subject: string
  text:    string
  html:    string
}

export interface Mailer {
  /** Transmits (or logs) the message. Resolves to the provider's message
   *  id on success. Rejects on transport failure — callers decide
   *  whether to surface or swallow. */
  sendMail(msg: MailMessage): Promise<{ messageId: string; transport: 'smtp' | 'log' }>
}

interface SmtpConfig {
  host:   string
  port:   number
  secure: boolean
  user:   string
  pass:   string
  from:   string
  source: 'db' | 'env'
}

/** Parse the `notes` JSON that the admin saves alongside SMTP credentials.
 *  Shape: `{"port": 587, "secure": true, "from": "noreply@..."}`. Missing
 *  keys fall back to sensible defaults. Invalid JSON is treated as empty. */
function parseSmtpNotes(notes: string | null | undefined): { port?: number; secure?: boolean; from?: string } {
  if (!notes || notes.trim().length === 0) return {}
  try {
    const obj = JSON.parse(notes)
    if (obj && typeof obj === 'object') {
      const port   = typeof obj.port   === 'number' ? obj.port :
                     typeof obj.port   === 'string' ? Number.parseInt(obj.port, 10) : undefined
      const secure = typeof obj.secure === 'boolean' ? obj.secure :
                     typeof obj.secure === 'string'  ? obj.secure === 'true' : undefined
      const from   = typeof obj.from   === 'string' ? obj.from : undefined
      return {
        ...(Number.isFinite(port) ? { port } : {}),
        ...(secure !== undefined ? { secure } : {}),
        ...(from ? { from } : {}),
      }
    }
  } catch {
    // Malformed notes — fall through to defaults; the admin can fix the
    // row from the UI without the API crashing.
  }
  return {}
}

/** Resolve the effective SMTP config from (DB first, env fallback). */
export async function resolveSmtpConfig(prisma: PrismaClient | null, env: Env): Promise<SmtpConfig | null> {
  if (prisma) {
    try {
      const row = await prisma.externalApiCredential.findFirst({
        where: { apiId: 'smtp' },
        orderBy: { updatedAt: 'desc' },
      })
      if (row?.baseUrl && row.username && row.apiKey) {
        const notes = parseSmtpNotes(row.notes)
        return {
          host:   row.baseUrl,
          port:   notes.port   ?? env.SMTP_PORT ?? 587,
          secure: notes.secure ?? env.SMTP_SECURE ?? false,
          user:   row.username,
          pass:   row.apiKey,
          from:   notes.from   ?? env.EMAIL_FROM,
          source: 'db',
        }
      }
    } catch {
      // DB-based config is best-effort — fall through to env below.
    }
  }
  if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) {
    return {
      host:   env.SMTP_HOST,
      port:   env.SMTP_PORT ?? 587,
      secure: env.SMTP_SECURE ?? false,
      user:   env.SMTP_USER,
      pass:   env.SMTP_PASS,
      from:   env.EMAIL_FROM,
      source: 'env',
    }
  }
  return null
}

const CRED_CACHE_MS = 30_000

interface CachedTransporter {
  transporter: Transporter
  config:      SmtpConfig
  expiresAt:   number
}

export function createMailer(env: Env, logger: FastifyBaseLogger, prisma: PrismaClient | null): Mailer {
  let cached: CachedTransporter | null = null

  async function currentTransporter(): Promise<CachedTransporter | null> {
    const now = Date.now()
    if (cached && cached.expiresAt > now) return cached
    const config = await resolveSmtpConfig(prisma, env)
    if (!config) { cached = null; return null }
    // Rebuild only if host/port/user changed — cheap identity check
    if (cached && cached.config.host === config.host && cached.config.port === config.port &&
        cached.config.user === config.user && cached.config.pass === config.pass && cached.config.secure === config.secure) {
      cached.expiresAt = now + CRED_CACHE_MS
      return cached
    }
    const transporter = nodemailer.createTransport({
      host: config.host, port: config.port, secure: config.secure,
      auth: { user: config.user, pass: config.pass },
    })
    logger.info(
      { host: config.host, port: config.port, secure: config.secure, from: config.from, source: config.source },
      '[mailer] SMTP transport (re)built',
    )
    cached = { transporter, config, expiresAt: now + CRED_CACHE_MS }
    return cached
  }

  return {
    async sendMail(msg) {
      const live = await currentTransporter()
      if (!live) {
        // No DB row + no env creds — log-mode fallback. Kept inline so a
        // single send still works end-to-end during local dev.
        const messageId = `log-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        logger.info(
          { messageId, from: env.EMAIL_FROM, to: msg.to, subject: msg.subject },
          `[mailer:log] EMAIL (not sent)\n--- subject ---\n${msg.subject}\n--- body ---\n${msg.text}\n---`,
        )
        return { messageId, transport: 'log' as const }
      }
      const info = await live.transporter.sendMail({
        from: live.config.from,
        to: msg.to,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
      })
      logger.info({ to: msg.to, subject: msg.subject, messageId: info.messageId, source: live.config.source }, '[mailer] sent')
      return { messageId: info.messageId, transport: 'smtp' as const }
    },
  }
}

/** Fastify plugin — decorates app with `app.mailer`. Prisma is injected so
 *  the mailer can read SMTP credentials entered through the admin UI. */
export const mailerPlugin = fp(async (app) => {
  const mailer = createMailer(app.env, app.log, app.prisma ?? null)
  app.decorate('mailer', mailer)
})

declare module 'fastify' {
  interface FastifyInstance {
    mailer: Mailer
  }
}
