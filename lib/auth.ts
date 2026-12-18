import { jwtVerify, SignJWT } from 'jose'
import { db } from './db'

export const SESSION_COOKIE = 'hs_token'
export const SESSION_TTL_SECONDS = 60 * 60 * 8

export type Role = 'CANDIDATE' | 'HR' | 'ADMIN'

export type SessionPayload = {
  sub: string
  name: string
  role: Role
  sessionVersion: number
}

export class AuthError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message)
    this.name = 'AuthError'
  }
}

type AuthRequest = {
  headers: { get(name: string): string | null }
  cookies?: { get(name: string): { value?: string } | undefined }
}

const ROLES = new Set<Role>(['CANDIDATE', 'HR', 'ADMIN'])
const JWT_ISSUER = 'hiresphere'
const JWT_AUDIENCE = 'hiresphere-web'

function signingKey(): Uint8Array {
  const secret = process.env.AUTH_SECRET
  if (!secret || new TextEncoder().encode(secret).length < 32) {
    throw new Error('AUTH_SECRET must be configured with at least 32 bytes.')
  }
  return new TextEncoder().encode(secret)
}

export async function createSessionToken(user: SessionPayload): Promise<string> {
  return new SignJWT({
    name: user.name,
    role: user.role,
    sessionVersion: user.sessionVersion,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.sub)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(signingKey())
}

export async function verifySession(token: string): Promise<SessionPayload | null> {
  const key = signingKey()
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    })
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.name !== 'string' ||
      typeof payload.role !== 'string' ||
      typeof payload.sessionVersion !== 'number' ||
      !Number.isInteger(payload.sessionVersion) ||
      !ROLES.has(payload.role as Role)
    ) {
      return null
    }
    return {
      sub: payload.sub,
      name: payload.name,
      role: payload.role as Role,
      sessionVersion: payload.sessionVersion,
    }
  } catch {
    return null
  }
}

export async function getSession(request: AuthRequest): Promise<SessionPayload | null> {
  const cookieToken = request.cookies?.get(SESSION_COOKIE)?.value
  if (cookieToken) {
    const session = await verifySession(cookieToken)
    if (session) return session
  }

  const authorization = request.headers.get('authorization')
  if (authorization?.startsWith('Bearer ')) {
    return verifySession(authorization.slice(7).trim())
  }
  return null
}

export async function requireAuth(
  request: AuthRequest,
  allowedRoles?: Role[],
): Promise<SessionPayload> {
  const session = await getSession(request)
  if (!session) {
    throw new AuthError('UNAUTHENTICATED', 'Authentication required', 401)
  }

  const user = await db.user.findUnique({
    where: { id: session.sub },
    select: { id: true, name: true, role: true, status: true, sessionVersion: true },
  })
  if (!user || user.status !== 'ACTIVE') {
    throw new AuthError('ACCOUNT_DISABLED', 'This account has been deactivated', 403)
  }
  if (user.sessionVersion !== session.sessionVersion) {
    throw new AuthError('UNAUTHENTICATED', 'Session has expired. Please sign in again.', 401)
  }
  if (!ROLES.has(user.role as Role)) {
    throw new AuthError('FORBIDDEN', 'This account has no permitted recruitment role', 403)
  }
  if (allowedRoles && !allowedRoles.includes(user.role as Role)) {
    throw new AuthError('FORBIDDEN', 'You do not have permission to perform this action', 403)
  }

  return {
    sub: user.id,
    name: user.name,
    role: user.role as Role,
    sessionVersion: user.sessionVersion,
  }
}

export function requireRole(request: AuthRequest, role: Role): Promise<SessionPayload> {
  return requireAuth(request, [role])
}

export const requireCandidate = (request: AuthRequest) => requireRole(request, 'CANDIDATE')
export const requireHR = (request: AuthRequest) => requireRole(request, 'HR')
export const requireAdmin = (request: AuthRequest) => requireRole(request, 'ADMIN')

const rateBuckets = new Map<string, { count: number; resetAt: number }>()

export function rateLimitAuth(
  ip: string,
  bucket: string,
  max: number,
  windowMs: number,
): void {
  const key = `${bucket}:${ip}`
  const now = Date.now()
  const current = rateBuckets.get(key)
  if (!current || current.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs })
    return
  }
  current.count += 1
  if (current.count > max) {
    throw new AuthError('RATE_LIMITED', 'Too many requests. Please try again later.', 429)
  }
}
