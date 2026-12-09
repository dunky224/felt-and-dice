import { FairStream, hashServerSeed } from '../../src/fairness/index.ts'
import { playInstant, type InstantGame } from '../../src/games/originals/index.ts'
import { verifyBet, type PublicBet, type VerifyResult } from '../../src/verify/index.ts'
import './verify.css'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

function el(tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v)
  if (text !== undefined) e.textContent = text
  return e
}

function kv(rows: [string, string][]): HTMLElement {
  const dl = el('dl', { class: 'v-kv' })
  for (const [k, v] of rows) { dl.append(el('dt', {}, k), el('dd', {}, v)) }
  return dl
}

const hundredths = (n: unknown) => (Number(n) / 100).toFixed(2)
function describeOutcome(game: string, o: Record<string, unknown>): string {
  if (game === 'dice') return `Rolled ${hundredths(o.roll).padStart(5, '0')} · ${o.win ? 'win' : 'loss'}`
  if (game === 'limbo') return `Result ${hundredths(o.result)}× · ${o.win ? 'win' : 'loss'}`
  return JSON.stringify(o)
}

function renderResult(out: HTMLElement, bet: PublicBet, r: VerifyResult) {
  out.replaceChildren()
  const box = el('div', { class: 'v-result' })
  const label = r.status === 'verified' ? ['ok', 'Verified: the recorded result is exactly what the seeds produce.']
    : r.status === 'pending_reveal' ? ['wait', 'Waiting for the server seed. It is revealed when the player rotates their seed pair.']
    : ['bad', 'Mismatch: the recorded result does not match the seeds.']
  box.append(el('p', { class: `v-status ${label[0]}` }, label[1]))
  box.append(kv([
    ['Game', bet.game], ['Recorded', describeOutcome(bet.game, bet.outcome)],
    ['Stake / payout', `${bet.amount} / ${bet.payout} ${bet.currency} minor units`],
    ['Client seed', bet.clientSeed], ['Nonce', String(bet.nonce)],
    ['Server seed hash', bet.serverSeedHash], ['Server seed', bet.serverSeed ?? 'not revealed yet'],
  ]))
  const ul = el('ul', { class: 'v-checks' })
  for (const c of r.checks) ul.append(el('li', c.ok ? {} : { class: 'bad' }, c.detail))
  box.append(ul)
  out.append(box)
}

$('lookup').addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const out = $('lookup-out')
  const id = ($('bet-id') as HTMLInputElement).value.trim().toLowerCase()
  out.replaceChildren(el('p', { class: 'v-muted' }, 'Fetching…'))
  history.replaceState(null, '', `/verify/${id}`)
  try {
    const res = await fetch(`/api/v1/bets/${encodeURIComponent(id)}`)
    if (!res.ok) { out.replaceChildren(el('p', { class: 'v-status bad' }, res.status === 404 ? 'No bet with that ID.' : `Lookup failed (${res.status}).`)); return }
    const bet = (await res.json()) as PublicBet
    renderResult(out, bet, verifyBet(bet))
  } catch {
    out.replaceChildren(el('p', { class: 'v-status bad' }, 'Network error. Try again.'))
  }
})

const gameSel = $('m-game') as HTMLSelectElement
const syncFields = () => document.querySelectorAll<HTMLElement>('[data-game]').forEach(f => { f.hidden = f.dataset.game !== gameSel.value })
gameSel.addEventListener('change', syncFields)
syncFields()

$('manual-form').addEventListener('submit', (ev) => {
  ev.preventDefault()
  const out = $('manual-out')
  const game = gameSel.value as InstantGame
  const serverSeed = ($('m-server') as HTMLInputElement).value.trim().toLowerCase()
  const clientSeed = ($('m-client') as HTMLInputElement).value
  const nonce = Number(($('m-nonce') as HTMLInputElement).value)
  const params = game === 'dice'
    ? { target: Math.round(Number(($('m-dice-target') as HTMLInputElement).value) * 100), direction: ($('m-dice-dir') as HTMLSelectElement).value }
    : { target: Math.round(Number(($('m-limbo-target') as HTMLInputElement).value) * 100) }
  try {
    const r = playInstant(game, params, new FairStream({ serverSeed, clientSeed, nonce }))
    out.replaceChildren(el('div', { class: 'v-result' }), )
    out.firstElementChild!.append(
      el('p', { class: 'v-status ok' }, describeOutcome(game, r.outcome)),
      kv([['SHA-256(server seed)', hashServerSeed(serverSeed)], ['Multiplier', `${(Number(r.multiplierBps) / 10000).toFixed(4)}×`]]),
      el('p', { class: 'v-muted' }, 'Compare the hash with the one you were shown before betting.'),
    )
  } catch (e) {
    out.replaceChildren(el('p', { class: 'v-status bad' }, (e as Error).message))
  }
})

const fromPath = /^\/verify\/([0-9a-f]{20})$/.exec(location.pathname)
if (fromPath) { ($('bet-id') as HTMLInputElement).value = fromPath[1]!; $('lookup').dispatchEvent(new Event('submit', { cancelable: true })) }
