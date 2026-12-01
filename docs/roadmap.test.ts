// Keeps docs/roadmap.html in step with the v1 build plan. If a milestone or
// gate is added to, removed from, or reordered in the build plan, this fails
// until the roadmap's data block matches. See CLAUDE.md → "Roadmap hygiene".
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const html = readFileSync(join(root, 'docs/roadmap.html'), 'utf8')
const plan = readFileSync(join(root, 'docs/v1/build-plan-account-linking.md'), 'utf8')

const json = html.match(/<script type="application\/json" id="roadmap-data">([\s\S]*?)<\/script>/)
const data = JSON.parse(json?.[1] ?? 'null')

type Item = { id: string; type: string; phase: string; status: string; date?: string; title: string; summary: string }
const STATUSES = ['done', 'active', 'next', 'planned', 'conditional']
const ISO = /^\d{4}-\d{2}-\d{2}$/

describe('docs/roadmap.html', () => {
  it('has a parseable data block', () => {
    expect(data).toBeTruthy()
    expect(data.updated).toMatch(ISO)
  })

  it('lists every build-plan milestone and gate, in plan order', () => {
    const planIds = [...plan.matchAll(/^### (M\d+[a-z]?|Gate \d+)\b/gm)].map((m) => m[1])
    expect(planIds.length).toBeGreaterThan(0)
    // Testing periods (type "test": Alpha, Beta) sit between build-plan headings.
    expect(data.track.filter((t: Item) => t.type !== 'test').map((t: Item) => t.id)).toEqual(planIds)
  })

  it('uses known phases and statuses', () => {
    const phases = new Set(data.phases.map((p: { id: string }) => p.id))
    for (const t of data.track as Item[]) {
      expect(phases, t.id).toContain(t.phase)
      expect(STATUSES, t.id).toContain(t.status)
      expect(['milestone', 'gate', 'test'], t.id).toContain(t.type)
      expect(t.type === 'gate', t.id).toBe(t.id.startsWith('Gate'))
      if (t.status === 'done') expect(t.date, `${t.id} needs a completion date`).toMatch(ISO)
    }
  })

  it('treats alpha and beta as testing periods, not build phases', () => {
    expect(data.phases.map((p: { name: string }) => p.name).join(' ')).not.toMatch(/alpha|beta/i)
    expect(data.track.filter((t: Item) => t.type === 'test').map((t: Item) => t.id)).toEqual(['Alpha', 'Beta'])
  })

  it('marks exactly one personal-linking landmark', () => {
    const marked = (data.track as (Item & { landmark?: { needs: unknown[] } })[]).filter((t) => t.landmark)
    expect(marked.map((t) => t.id)).toEqual(['M5'])
    expect(marked[0].landmark!.needs.length).toBeGreaterThan(0)
  })

  it('keeps dated entries in order', () => {
    const changes: string[] = data.planChanges.map((c: { date: string }) => c.date)
    expect(changes).toEqual([...changes].sort().reverse())
    expect(changes[0] <= data.updated).toBe(true)
  })
})
