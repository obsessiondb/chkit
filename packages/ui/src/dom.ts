export function find<K extends keyof HTMLElementTagNameMap>(
  parent: ParentNode,
  selector: K
): HTMLElementTagNameMap[K]
export function find<T extends HTMLElement = HTMLElement>(parent: ParentNode, selector: string): T
export function find(parent: ParentNode, selector: string) {
  const match = parent.querySelector(selector)
  if (!(match instanceof HTMLElement)) throw new Error(`Missing Workbench control ${selector}`)
  return match
}
