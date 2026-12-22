import { createHash, randomUUID } from 'node:crypto'

declare const brand: unique symbol
type Generated<Kind extends string> = string & { readonly [brand]: Kind }
export type EventId = Generated<'event'>
export type Keyword = Generated<'keyword'>
export type Email = Generated<'email'>
export type Username = Generated<'username'>
export type ContactId = Generated<'contact'>
export type Person = { readonly id: ContactId; readonly username: Username }

// A local sequence lets a failing scenario be reproduced without sharing a seed across concurrent tests.
export function createRandom(seed: string = randomUUID()) {
  let sequence = 0
  function token() {
    return createHash('sha256').update(`${seed}:${sequence++}`).digest('hex')
  }
  function id() {
    const hex = token()
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
  }
  const username = () => `user_${token().slice(0, 12)}` as Username
  const contactId = () => id() as ContactId
  return {
    seed,
    id,
    token,
    accountId: () => String(BigInt(`0x${token().slice(0, 14)}`) + 10n ** 16n),
    username,
    contactId,
    person: (): Person => ({ id: contactId(), username: username() }),
    eventId: () => id() as EventId,
    keyword: () => `key_${token().slice(0, 12)}` as Keyword,
    email: () => `user_${token().slice(0, 12)}@example.org` as Email,
    invalidEmail: () => `user_${token().slice(0, 12)}@`,
    text: () => `text_${token().slice(0, 12)}`,
  }
}

export const random = createRandom()
