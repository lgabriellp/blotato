import { health } from '../../../lib/http'
import { database } from '../../../lib/local'
export const dynamic = 'force-dynamic'
export async function GET() {
  return health(database)
}
