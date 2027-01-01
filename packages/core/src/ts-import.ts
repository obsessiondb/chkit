import { realpath } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

type ModuleNamespace = Record<string, unknown>
type ModuleImporter = (id: string) => Promise<ModuleNamespace>

let cachedNodeImporter: ModuleImporter | null = null

// Bun never settles a second import() of a file that failed to parse, and resolves one whose evaluation threw to the half-evaluated module, so failures are kept and thrown again.
// Bun knows a module by its real path, so the kept failure uses it too.
const failedBunImports = new Map<string, unknown>()

function isBun(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
}

async function getNodeImporter(): Promise<ModuleImporter> {
  if (cachedNodeImporter) return cachedNodeImporter
  const { createJiti } = await import('jiti')
  const jiti = createJiti(import.meta.url)
  cachedNodeImporter = (id) => jiti.import(id) as Promise<ModuleNamespace>
  return cachedNodeImporter
}

/** Bun imports TypeScript natively; plain Node cannot, so `.ts` files go through jiti there. */
export async function importModuleFile(absolutePath: string): Promise<ModuleNamespace> {
  if (isBun()) return importWithBun(absolutePath)
  const nodeImport = await getNodeImporter()
  return nodeImport(absolutePath)
}

async function importWithBun(absolutePath: string): Promise<ModuleNamespace> {
  // A path that does not resolve is imported as given, so the import reports it.
  const href = pathToFileURL(await realpath(absolutePath).catch(() => absolutePath)).href
  if (failedBunImports.has(href)) throw failedBunImports.get(href)
  try {
    return (await import(href)) as ModuleNamespace
  } catch (error) {
    failedBunImports.set(href, error)
    throw error
  }
}
