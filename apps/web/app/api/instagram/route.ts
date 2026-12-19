import { after } from 'next/server'
import { webhook } from '../../../lib/http'
import { runJobs, type Settings } from '../../../lib/jobs'
import { database } from '../../../lib/local'
export const dynamic = 'force-dynamic'
export async function GET(request: Request) {
  const env = process.env as Settings
  return webhook(request, env, database, () => after(async () => runJobs(await database(), env, false)))
}
export const POST = GET
