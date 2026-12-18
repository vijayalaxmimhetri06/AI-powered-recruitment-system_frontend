import { hash } from 'bcryptjs'
import { PrismaClient } from '@prisma/client'

if (process.env.NODE_ENV === 'production') {
  throw new Error('The development HR seed cannot run in production.')
}

const email = (process.env.DEV_HR_EMAIL ?? 'hr@hiresphere.ai').trim().toLowerCase()
const password = process.env.DEV_HR_PASSWORD ?? 'Password@123'

if (!email || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
  throw new Error('Set a valid DEV_HR_EMAIL and an 8-72 byte DEV_HR_PASSWORD.')
}

const prisma = new PrismaClient()

try {
  const existing = await prisma.user.findUnique({ where: { email } })
  if (existing) {
    if (existing.role !== 'HR') {
      throw new Error(`The development HR email ${email} is already assigned to another role.`)
    }
    console.log(`Development HR account already exists: ${email}`)
  } else {
    await prisma.user.create({
      data: {
        name: 'Development HR',
        email,
        passwordHash: await hash(password, 12),
        role: 'HR',
        status: 'ACTIVE',
      },
    })
    console.log(`Created development HR account: ${email}`)
    if (!process.env.DEV_HR_PASSWORD) {
      console.log('Development-only default password: Password@123')
    }
  }
} finally {
  await prisma.$disconnect()
}
