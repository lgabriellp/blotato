import { createRandom } from '@bloatato/testing/random'

function sample(source: ReturnType<typeof createRandom>) {
  return {
    eventId: source.eventId(),
    person: source.person(),
    keyword: source.keyword(),
    email: source.email(),
    invalidEmail: source.invalidEmail(),
  }
}

export class TestEnv {
  private samples: ReturnType<typeof sample>[] = []
  generate({ seed, count }: { seed: string; count: number }) {
    const source = createRandom(seed)
    for (let i = 0; i < count; i++) this.samples.push(sample(source))
  }
  getSamples() {
    return this.samples
  }
  getDistinctFields() {
    const [first, second] = this.samples
    return {
      event: first.eventId !== second.eventId,
      contact: first.person.id !== second.person.id,
      username: first.person.username !== second.person.username,
      keyword: first.keyword !== second.keyword,
      email: first.email !== second.email,
    }
  }
}
