import { randomBytes, createHash } from 'node:crypto'
import type { NextApiRequest, NextApiResponse } from 'next'
import { compare, hash } from 'bcryptjs'
import { z } from 'zod'
import {
  AuthError,
  createSessionToken,
  getSession,
  requireAuth,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  rateLimitAuth,
  type Role,
} from '../../../lib/auth'
import { db } from '../../../lib/db'

const registerSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.email().max(254),
  password: z.string().min(8).max(72),
  phone: z.string().trim().max(32).optional(),
}).strict()

const loginSchema = z.object({
  email: z.email().max(254),
  password: z.string().min(1).max(72),
}).strict()

const forgotPasswordSchema = z.object({
  email: z.email().max(254),
}).strict()

const resetPasswordSchema = z.object({
  token: z.string().min(32).max(256),
  password: z.string().min(8).max(72),
}).strict()

const authUserInclude = {
  candidateProfile: {
    select: {
      id: true,
      phone: true,
      headline: true,
      experienceYears: true,
      education: true,
      summary: true,
    },
  },
} as const

type AuthUserRecord = {
  id: string
  name: string
  email: string
  role: string
  status: string
  candidateProfile: {
    id: string
    phone: string | null
    headline: string | null
    experienceYears: number | null
    education: string | null
    summary: string | null
  } | null
}

function publicUser(user: AuthUserRecord) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role as Role,
    status: user.status,
    phone: user.candidateProfile?.phone ?? null,
    candidateProfile: user.candidateProfile,
  }
}

function sendOk<T>(res: NextApiResponse, data: T, status = 200): void {
  res.status(status).json({ ok: true, data })
}

function sendError(
  res: NextApiResponse,
  code: string,
  message: string,
  status: number,
  details?: unknown,
): void {
  res.status(status).json({ ok: false, error: { code, message, details } })
}

function parseBody<T>(res: NextApiResponse, schema: z.ZodType<T>, body: unknown): T | null {
  const parsed = schema.safeParse(body)
  if (parsed.success) return parsed.data
  sendError(
    res,
    'VALIDATION_ERROR',
    'Invalid request data',
    422,
    parsed.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  )
  return null
}

function setSessionCookie(res: NextApiResponse, token: string): void {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secure}`,
  )
}

function clearSessionCookie(res: NextApiResponse): void {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`)
}

function clientIp(req: NextApiRequest): string {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim()
  }
  return req.socket.remoteAddress ?? 'unknown'
}

function toAuthRequest(req: NextApiRequest) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value)
    else if (Array.isArray(value)) headers.set(name, value.join(', '))
  }
  return {
    headers,
    cookies: {
      get(name: string) {
        const value = req.cookies[name]
        return value ? { value } : undefined
      },
    },
  }
}

function resetTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

async function register(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  rateLimitAuth(clientIp(req), 'register', 5, 60 * 60 * 1000)
  const input = parseBody(res, registerSchema, req.body)
  if (!input) return
  if (Buffer.byteLength(input.password, 'utf8') > 72) {
    sendError(res, 'VALIDATION_ERROR', 'Password must be no more than 72 bytes.', 422)
    return
  }

  const email = input.email.trim().toLowerCase()
  try {
    const user = await db.user.create({
      data: {
        name: input.name,
        email,
        passwordHash: await hash(input.password, 12),
        role: 'CANDIDATE',
        status: 'ACTIVE',
        candidateProfile: { create: { phone: input.phone || null } },
      },
      include: authUserInclude,
    })
    const token = await createSessionToken({
      sub: user.id,
      name: user.name,
      role: 'CANDIDATE',
      sessionVersion: user.sessionVersion,
    })
    setSessionCookie(res, token)
    sendOk(res, { user: publicUser(user), token }, 201)
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'P2002'
    ) {
      sendError(res, 'EMAIL_EXISTS', 'An account with this email already exists.', 409)
      return
    }
    throw error
  }
}

async function login(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  rateLimitAuth(clientIp(req), 'login', 10, 15 * 60 * 1000)
  const input = parseBody(res, loginSchema, req.body)
  if (!input) return
  if (Buffer.byteLength(input.password, 'utf8') > 72) {
    sendError(res, 'INVALID_CREDENTIALS', 'Email or password is incorrect.', 401)
    return
  }

  const user = await db.user.findUnique({
    where: { email: input.email.trim().toLowerCase() },
    include: authUserInclude,
  })
  if (!user || !(await compare(input.password, user.passwordHash))) {
    sendError(res, 'INVALID_CREDENTIALS', 'Email or password is incorrect.', 401)
    return
  }
  if (user.status !== 'ACTIVE') {
    sendError(res, 'ACCOUNT_DISABLED', 'This account has been deactivated.', 403)
    return
  }
  if (!['CANDIDATE', 'HR', 'ADMIN'].includes(user.role)) {
    sendError(res, 'FORBIDDEN', 'This account has no permitted recruitment role.', 403)
    return
  }

  const token = await createSessionToken({
    sub: user.id,
    name: user.name,
    role: user.role as Role,
    sessionVersion: user.sessionVersion,
  })
  setSessionCookie(res, token)
  sendOk(res, { user: publicUser(user), token })
}

async function currentUser(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  const request = toAuthRequest(req)
  const session = await requireAuth(request)
  const user = await db.user.findUnique({
    where: { id: session.sub },
    include: authUserInclude,
  })
  if (!user) {
    throw new AuthError('UNAUTHENTICATED', 'Authentication required', 401)
  }
  sendOk(res, { user: publicUser(user) })
}

async function forgotPassword(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  rateLimitAuth(clientIp(req), 'forgot-password', 5, 60 * 60 * 1000)
  const input = parseBody(res, forgotPasswordSchema, req.body)
  if (!input) return

  const response: { message: string; devResetToken?: string } = {
    message: 'If that email exists, a reset link has been created.',
  }
  const user = await db.user.findUnique({
    where: { email: input.email.trim().toLowerCase() },
    select: { id: true },
  })
  if (!user) {
    sendOk(res, response)
    return
  }

  const token = randomBytes(32).toString('base64url')
  const tokenHash = resetTokenHash(token)
  await db.$transaction([
    db.passwordResetToken.deleteMany({ where: { userId: user.id } }),
    db.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    }),
  ])
  if (process.env.NODE_ENV !== 'production') {
    response.devResetToken = token
  }
  sendOk(res, response)
}

async function resetPassword(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  const input = parseBody(res, resetPasswordSchema, req.body)
  if (!input) return
  if (Buffer.byteLength(input.password, 'utf8') > 72) {
    sendError(res, 'VALIDATION_ERROR', 'Password must be no more than 72 bytes.', 422)
    return
  }

  const tokenHash = resetTokenHash(input.token)
  const reset = await db.passwordResetToken.findUnique({
    where: { tokenHash },
    select: { id: true, userId: true, expiresAt: true },
  })
  if (!reset || reset.expiresAt <= new Date()) {
    sendError(res, 'INVALID_RESET_TOKEN', 'This password reset token is invalid or expired.', 400)
    return
  }

  const passwordHash = await hash(input.password, 12)
  await db.$transaction(async (transaction) => {
    const consumed = await transaction.passwordResetToken.deleteMany({
      where: { id: reset.id, expiresAt: { gt: new Date() } },
    })
    if (consumed.count !== 1) {
      throw new AuthError('INVALID_RESET_TOKEN', 'This password reset token is invalid or expired.', 400)
    }
    await transaction.user.update({
      where: { id: reset.userId },
      data: { passwordHash, sessionVersion: { increment: 1 } },
    })
    await transaction.passwordResetToken.deleteMany({ where: { userId: reset.userId } })
  })
  sendOk(res, { message: 'Password updated successfully.' })
}

export default async function authHandler(
  req: NextApiRequest,
  res: NextApiResponse,
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store')
  const action = req.query.action
  const route = Array.isArray(action) ? action[0] : action

  try {
    if (route === 'me' && req.method === 'GET') {
      await currentUser(req, res)
      return
    }
    if (route === 'register' && req.method === 'POST') {
      await register(req, res)
      return
    }
    if (route === 'login' && req.method === 'POST') {
      await login(req, res)
      return
    }
    if (route === 'logout' && req.method === 'POST') {
      const session = await getSession(toAuthRequest(req))
      if (session) {
        await db.user.updateMany({
          where: { id: session.sub, sessionVersion: session.sessionVersion },
          data: { sessionVersion: { increment: 1 } },
        })
      }
      clearSessionCookie(res)
      sendOk(res, { message: 'Signed out.' })
      return
    }
    if (route === 'forgot-password' && req.method === 'POST') {
      await forgotPassword(req, res)
      return
    }
    if (route === 'reset-password' && req.method === 'POST') {
      await resetPassword(req, res)
      return
    }
    if (!['me', 'register', 'login', 'logout', 'forgot-password', 'reset-password'].includes(route ?? '')) {
      sendError(res, 'NOT_FOUND', 'Authentication endpoint not found.', 404)
      return
    }
    res.setHeader('Allow', route === 'me' ? 'GET' : 'POST')
    sendError(res, 'METHOD_NOT_ALLOWED', 'Method not allowed.', 405)
  } catch (error) {
    if (error instanceof AuthError) {
      sendError(res, error.code, error.message, error.status)
      return
    }
    console.error('[AUTH] Unhandled error:', error)
    sendError(res, 'INTERNAL_ERROR', 'An unexpected error occurred.', 500)
  }
}

export const config = {
  api: {
    bodyParser: { sizeLimit: '10kb' },
  },
}
