interface Held {
  /** The live object or part the name stands for, under its live name; `''` for one the migrations made. */
  live: string
  /** Whether a statement added it. With IF NOT EXISTS, the live one may have stayed. */
  added: boolean
}

/** Follows names through DROP, CREATE or ADD, and RENAME, to find the live ones that a new one replaces. */
export class LiveNames<Site> {
  private readonly holds = new Map<string, Held>()
  private readonly vacated = new Map<string, { live: string; dropped: boolean; site: Site }>()
  private readonly replaced = new Map<string, { live: string; site: Site }>()

  held(name: string): Held {
    return this.holds.get(name) ?? { live: name, added: false }
  }

  add(name: string, ifNotExists: boolean): void {
    if (this.holds.has(name)) return
    this.fill(name, { live: ifNotExists && !this.vacated.has(name) ? name : '', added: true })
  }

  drop(name: string, site: Site): void {
    const { live } = this.held(name)
    this.vacate(name)
    if (live) this.vacated.set(name, { live, dropped: true, site })
  }

  /** Each pair is `[from, to]`. Pairs given together move at once, as EXCHANGE does. */
  move(pairs: ReadonlyArray<readonly [string, string]>, site: Site): void {
    const moved = pairs.map(([from, to]) => ({ from, to, held: this.held(from) }))
    for (const { from, held } of moved) {
      this.vacate(from)
      if (held.live === from) this.vacated.set(from, { live: from, dropped: false, site })
    }
    for (const { to, held } of moved) this.fill(to, held)
  }

  /** The replaced live names, each with the statement that took it away. */
  list(): Map<string, Site> {
    const sites = new Map<string, Site>()
    for (const [name, { live, site }] of this.replaced) if (name === live || !sites.has(live)) sites.set(live, site)
    return sites
  }

  private vacate(name: string): void {
    this.holds.delete(name)
    this.replaced.delete(name)
  }

  private fill(name: string, held: Held): void {
    this.holds.set(name, held)
    const before = this.vacated.get(name)
    // A live one that only moved to another name lost nothing, unless a new one took its place.
    if (before && before.live !== held.live && (before.dropped || held.added)) this.replaced.set(name, before)
  }
}
