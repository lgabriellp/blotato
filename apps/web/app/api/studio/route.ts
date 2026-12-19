import { studio } from '../../../lib/http'
import { database } from '../../../lib/local'
export const dynamic = 'force-dynamic'
export async function GET(request: Request) {
  return studio(request, await database())
}
export const POST = GET
