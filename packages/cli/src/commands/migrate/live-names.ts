interface Held {
  /** The live name of what the name stands for; `''` for something the migrations made. */
  live: string
  /** Whether a statement added it. With IF NOT EXISTS, the live one may have stayed. */
  added: boolean
}

/** Follows names through DROP, CREATE or ADD, and RENAME, to find the live ones that something else replaces. */
export class LiveNames<Site> {
  private readonly holds = new Map<string, Held>()
  /** The statement that dropped each live one, or else took its name. */
  private readonly left = new Map<string, { site: Site; droppedAs?: string }>()

  held(name: string): Held {
    return this.holds.get(name) ?? { live: name, added: false }
  }

  add(name: string, ifNotExists: boolean): void {
    if (this.holds.has(name)) return
    this.holds.set(name, { live: ifNotExists && !this.left.has(name) ? name : '', added: true })
  }

  drop(name: string, site: Site): void {
    const { live } = this.held(name)
    this.holds.delete(name)
    if (live) this.left.set(live, { site, droppedAs: name })
  }

  rename(from: string, to: string, site: Site): void {
    const held = this.held(from)
    this.holds.delete(from)
    this.holds.set(to, held)
    if (held.live === from) this.left.set(from, { site })
  }

  /** The live names that something new has now, or whose last name was dropped and is in use again. */
  replaced(): Map<string, Site> {
    const sites = new Map<string, Site>()
    for (const [live, { site, droppedAs }] of this.left) {
      const now = this.holds.get(live)
      const renewed = now?.added === true && now.live !== live
      if (renewed || (droppedAs !== undefined && this.holds.has(droppedAs))) sites.set(live, site)
    }
    return sites
  }
}
