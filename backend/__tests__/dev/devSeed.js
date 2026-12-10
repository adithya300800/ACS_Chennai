'use strict';

// DEV/TEST-ONLY data setup: creates one active project (+ an assignment for
// the seeded admin) so the BOQ Generator page has a project to run against.
// The BOQ route needs an ACTIVE project; admins bypass the assignment check,
// but we add the assignment too so the project shows up in the picker.
//
// Run:  node __tests__/dev/devSeed.js   (after `npm run db:seed`)

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function main() {
  const admin = await prisma.employee.findUnique({ where: { email: 'admin@acschennai.com' } });
  if (!admin) throw new Error('No admin@acschennai.com — run `npm run db:seed` first.');

  const project = await prisma.project.upsert({
    where: { name: 'Dev Test Project' },
    update: { isActive: true },
    create: {
      name: 'Dev Test Project',
      code: 'DEV-001',
      client: 'ACS Chennai (local dev)',
      location: 'Chennai',
      isActive: true,
      createdById: admin.id,
    },
  });

  await prisma.projectAssignment.upsert({
    where: { projectId_employeeId: { projectId: project.id, employeeId: admin.id } },
    update: {},
    create: { projectId: project.id, employeeId: admin.id, role: 'Project Manager', assignedById: admin.id },
  });

  console.log(`[dev-seed] active project: ${project.name} (${project.id})`);
  console.log('[dev-seed] login as admin@acschennai.com / admin123');
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
