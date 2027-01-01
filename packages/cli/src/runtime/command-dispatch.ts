import {
	expandShortFlags,
	type FlagDef,
	MissingFlagValueError,
	type ParsedFlags,
	parseFlags,
	UnknownFlagError,
} from '@chkit/core'

import {
	type ChxPluginCommand,
	type PluginRuntime,
	typedFlags,
} from '../plugins.js'
import type { CommandRegistry, RegisteredCommand } from './command-registry.js'
import { debug } from './debug.js'
import { GLOBAL_FLAGS, TABLE_FLAG } from './global-flags.js'
import {
	emitJson,
	emitJsonError,
	printOutput,
	writeStdout,
} from './json-output.js'
import { loadSchemaDefinitions } from './schema-loader.js'
import { resolveTableScope, tableKeysFromDefinitions } from './table-scope.js'

function extractPositionals(
	argv: string[],
	flagDefs: readonly FlagDef[],
): string[] {
	const byName = new Map<string, FlagDef>()
	for (const def of flagDefs) byName.set(def.name, def)

	const tokens = expandShortFlags(argv, flagDefs)
	const positionals: string[] = []
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]
		if (token === undefined) continue
		if (!token.startsWith('--')) {
			positionals.push(token)
			continue
		}
		const eqIdx = token.indexOf('=')
		const name = eqIdx === -1 ? token : token.slice(0, eqIdx)
		const def = byName.get(name)
		if (def && def.type !== 'boolean' && eqIdx === -1) {
			i += 1
		}
	}
	return positionals
}

function splitQueryArgs(
	argv: string[],
	flagDefs: readonly FlagDef[],
): {
	flagArgs: string[]
	positionals: string[]
} {
	const byName = new Map<string, FlagDef>()
	for (const def of flagDefs) byName.set(def.name, def)

	// Before scanning, so a value flag never takes `--` as its value.
	const { flagArgs: tokens, rest } = splitAtEndOfFlags(expandShortFlags(argv, flagDefs))
	const flagArgs: string[] = []
	const positionals: string[] = []
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]
		if (token === undefined) continue

		const eqIdx = token.startsWith('--') ? token.indexOf('=') : -1
		const name = eqIdx === -1 ? token : token.slice(0, eqIdx)
		const def = byName.get(name)
		if (!def) {
			if (looksLikeFlag(token)) flagArgs.push(token)
			else positionals.push(token)
			continue
		}

		flagArgs.push(token)
		if (def.type !== 'boolean' && eqIdx === -1) {
			const next = tokens[i + 1]
			if (next !== undefined) {
				flagArgs.push(next)
				i += 1
			}
		}
	}

	return { flagArgs, positionals: [...positionals, ...rest] }
}

function splitAtEndOfFlags(argv: string[]): { flagArgs: string[]; rest: string[] } {
	const end = argv.indexOf('--')
	if (end === -1) return { flagArgs: argv, rest: [] }
	return { flagArgs: argv.slice(0, end), rest: argv.slice(end + 1) }
}

export class UnexpectedArgumentsError extends Error {
	constructor(args: readonly string[]) {
		super(`Got unexpected extra argument(s) (${args.join(' ')})`)
		this.name = 'UnexpectedArgumentsError'
	}
}

export function parsePluginCommandArgs(
	argv: string[],
	flagDefs: readonly FlagDef[],
): { flags: ParsedFlags; positionals: string[] } {
	const { flagArgs, rest } = splitAtEndOfFlags(argv)
	return {
		flags: parseFlags(flagArgs, flagDefs),
		positionals: [...extractPositionals(flagArgs, flagDefs), ...rest],
	}
}

/** SQL can start with a line comment (`-- note\nSELECT 1`): a line break, or whitespace before any `=`, makes the token SQL. */
function looksLikeFlag(token: string): boolean {
	if (!token.startsWith('-') || token === '-') return false
	if (/[\r\n]/.test(token)) return false
	const eqIdx = token.indexOf('=')
	const name = eqIdx === -1 ? token : token.slice(0, eqIdx)
	return !/\s/.test(name)
}

export function parseCommandArgs(
	commandName: string,
	argv: string[],
	flagDefs: readonly FlagDef[],
	{ rejectPositionals = false }: { rejectPositionals?: boolean } = {},
): { flags: ParsedFlags; positionals: string[] } | null {
	if (commandName === 'query') {
		const { flagArgs, positionals } = splitQueryArgs(argv, flagDefs)
		const flags = parseFlagsOrReport(commandName, flagArgs, flagDefs)
		if (!flags) return null
		return { flags, positionals }
	}

	const { flagArgs, rest } = splitAtEndOfFlags(argv)
	const flags = parseFlagsOrReport(commandName, flagArgs, flagDefs)
	if (!flags) return null
	const positionals = [...extractPositionals(flagArgs, flagDefs), ...rest]
	if (rejectPositionals && positionals.length > 0) {
		reportCommandUsageError(
			commandName,
			new UnexpectedArgumentsError(positionals).message,
			flags['--json'] === true,
		)
		return null
	}
	return { flags, positionals }
}

const CORE_COMMANDS_WITH_POSITIONALS = new Set(['query', 'snapshot', 'plugin'])

function commandArgsOptions(commandName: string, resolved: RegisteredCommand) {
	const isCore = resolved.pluginName === undefined || resolved.pluginName === 'core'
	return { rejectPositionals: isCore && !CORE_COMMANDS_WITH_POSITIONALS.has(commandName) }
}

export function reportStrayArgs(commandName: string, args: string[], jsonMode: boolean): void {
	reportCommandUsageError(commandName, new UnexpectedArgumentsError(args).message, jsonMode)
}

function reportsStrayPluginArgs(
	commandName: string,
	resolved: RegisteredCommand,
	subcommandName: string | undefined,
	parsed: { flags: ParsedFlags; positionals: string[] },
): boolean {
	const target = resolved.subcommands?.find((s) => s.name === subcommandName) ?? resolved
	if (target.takesArgs !== false) return false
	const args = withoutSubcommandName(parsed.positionals, subcommandName)
	if (args.length === 0) return false
	reportStrayArgs(commandName, args, parsed.flags['--json'] === true)
	return true
}

export function parseInitFlags(input: {
	argv: string[]
	commandName: string
	resolved: RegisteredCommand
	registry: CommandRegistry
	plugins: PluginRuntime['plugins']
}): ParsedFlags | null {
	const argsAfterCommand = input.argv.slice(1)
	if (input.commandName === 'plugin') {
		return parseForwardedInitFlags(argsAfterCommand, input.plugins)
	}
	const subcommand = matchSubcommand(
		argsAfterCommand,
		input.resolved,
		input.registry.globalFlags,
	)
	// runResolvedCommand prints help or the unknown subcommand error after onInit.
	if (!subcommand.ok) return {}
	const parsed = parseCommandArgs(
		input.commandName,
		argsAfterCommand,
		input.registry.resolveFlags(input.commandName, subcommand.name),
		commandArgsOptions(input.commandName, input.resolved),
	)
	if (!parsed) return null
	if (reportsStrayPluginArgs(input.commandName, input.resolved, subcommand.name, parsed)) {
		return null
	}
	return parsed.flags
}

export function forwardedCommandFlags(
	plugins: PluginRuntime['plugins'],
	pluginName: string,
	command: ChxPluginCommand,
): FlagDef[] {
	const extensionFlags = plugins.flatMap((entry) =>
		(entry.plugin.extendCommands ?? []).flatMap((extension) => {
			const targets = Array.isArray(extension.command)
				? extension.command
				: [extension.command]
			return targets.some((target) => findForwardedPlugin(plugins, target)?.plugin.manifest.name === pluginName)
				? [...extension.flags]
				: []
		}),
	)
	return [...(command.flags ?? []), ...extensionFlags]
}

export function findForwardedPlugin(plugins: PluginRuntime['plugins'], name: string | undefined) {
	const byName = (namespace: string | undefined) =>
		plugins.find((entry) => !entry.internal && entry.plugin.manifest.name === namespace)
	return byName(name) ?? (name === 'sync' ? byName('ingest') : undefined)
}

/** `chkit plugin -- p c x` runs `p c` with `-- x`, as click reads it in chkit-py. */
export function routeForwardedArgs(rest: string[]): {
	pluginName: string | undefined
	commandName: string | undefined
	commandArgs: string[]
} {
	const end = rest.indexOf('--')
	if (end === -1 || end >= 2) {
		const [pluginName, commandName, ...commandArgs] = rest
		return { pluginName, commandName, commandArgs }
	}
	const [pluginName, commandName, ...after] = [
		...rest.slice(0, end),
		...rest.slice(end + 1),
	]
	return { pluginName, commandName, commandArgs: ['--', ...after] }
}

function parseForwardedInitFlags(
	argsAfterCommand: string[],
	plugins: PluginRuntime['plugins'],
): ParsedFlags | null {
	const { flags, rest } = forwarderFlags(argsAfterCommand)
	const { pluginName, commandName, commandArgs } = routeForwardedArgs(rest)
	const plugin = findForwardedPlugin(plugins, pluginName)?.plugin
	const command = plugin?.commands?.find((cmd) => cmd.name === commandName)
	if (!plugin || !command) return flags
	const defs = forwardedCommandFlags(plugins, plugin.manifest.name, command)
	try {
		const parsed = parsePluginCommandArgs(commandArgs, defs)
		if (command.takesArgs === false && parsed.positionals.length > 0) {
			reportStrayArgs('plugin', parsed.positionals, flags['--json'] === true)
			return null
		}
		return { ...flags, ...parsed.flags }
	} catch (error) {
		if (
			error instanceof UnknownFlagError ||
			error instanceof MissingFlagValueError
		) {
			if (flags['--json'] === true) {
				emitJson('plugin', { ok: false, error: error.message })
			} else {
				console.error(error.message)
			}
			process.exitCode = 1
			return null
		}
		throw error
	}
}

export function forwardedPluginName(argsAfterCommand: string[]): string | undefined {
	return routeForwardedArgs(forwarderFlags(argsAfterCommand).rest).pluginName
}

function forwarderFlags(argsAfterCommand: string[]): {
	flags: ParsedFlags
	rest: string[]
} {
	const { jsonMode, rest } = stripGlobalFlags(argsAfterCommand)
	const flags: ParsedFlags = {}
	if (jsonMode) flags['--json'] = true
	return { flags, rest }
}

function matchSubcommand(
	argsAfterCommand: string[],
	resolved: RegisteredCommand,
	globalFlags: readonly FlagDef[],
):
	| { ok: true; name: string | undefined }
	| { ok: false; token: string | undefined } {
	if (!resolved.subcommands) return { ok: true, name: undefined }
	const commandToken = extractPositionals(argsAfterCommand, [...globalFlags, TABLE_FLAG, ...resolved.flags])[0]
	const matchedSub = resolved.subcommands.find((s) => s.name === commandToken)
	if (matchedSub) return { ok: true, name: matchedSub.name }
	if (resolved.subcommands.length === 1) {
		return { ok: true, name: resolved.subcommands[0]?.name }
	}
	return { ok: false, token: commandToken }
}

function stripGlobalFlags(argv: string[]): {
	jsonMode: boolean
	rest: string[]
} {
	const rest: string[] = []
	const leadingTable: string[] = []
	let jsonMode = false

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i] as string
		if (token === '--') {
			rest.push(...argv.slice(i))
			break
		}
		if (token === '--json') {
			jsonMode = true
			continue
		}
		if (token === '--config' && i + 1 < argv.length) {
			i++
			continue
		}
		if (token.startsWith('--config=')) {
			continue
		}
		const tableToken = expandShortFlags([token], [TABLE_FLAG])[0] as string
		if (rest.length < 2 && (tableToken === '--table' || tableToken.startsWith('--table='))) {
			leadingTable.push(tableToken)
			const value = argv[i + 1]
			if (tableToken === '--table' && value !== undefined && !value.startsWith('--')) {
				leadingTable.push(value)
				i++
			}
			continue
		}
		rest.push(token)
	}

	return { jsonMode, rest: [...rest.slice(0, 2), ...leadingTable, ...rest.slice(2)] }
}

export function parseFlagsOrReport(
	commandName: string,
	args: string[],
	defs: readonly FlagDef[],
): ParsedFlags | null {
	try {
		return parseFlags(args, defs)
	} catch (error) {
		if (
			error instanceof UnknownFlagError ||
			error instanceof MissingFlagValueError
		) {
			reportCommandUsageError(commandName, error.message, args.includes('--json'))
			return null
		}
		throw error
	}
}

function reportCommandUsageError(
	commandName: string,
	message: string,
	jsonMode: boolean,
): void {
	console.error(message)
	if (jsonMode) emitJsonError(commandName, { code: 'usage', message })
	process.exitCode = 1
}

async function resolvePluginTableScope(input: {
	schemaGlobs: string | string[]
	tableSelector: string | undefined
}) {
	// Skip the import: a load error swallowed here would hide the command's own, and Bun never settles a second import() of a file that failed to parse.
	if (!input.tableSelector) return resolveTableScope(undefined, [])
	try {
		const definitions = await loadSchemaDefinitions(input.schemaGlobs)
		return resolveTableScope(
			input.tableSelector,
			tableKeysFromDefinitions(definitions),
		)
	} catch {
		return resolveTableScope(input.tableSelector, [])
	}
}

function withoutSubcommandName(
	positionals: string[],
	subcommandName: string | undefined,
): string[] {
	if (subcommandName === undefined || positionals[0] !== subcommandName) {
		return positionals
	}
	return positionals.slice(1)
}

export async function runResolvedCommand(input: {
	argv: string[]
	commandName: string
	resolved: RegisteredCommand
	registry: CommandRegistry
	config: Parameters<PluginRuntime['runOnConfigLoaded']>[0]['config']
	configPath: string
	pluginRuntime: PluginRuntime
	onAmbiguousPluginSubcommand?: (token: string | undefined) => void
}): Promise<void> {
	debug('dispatch', `routing to plugin command "${input.commandName}"`)
	const argsAfterCommand = input.argv.slice(1)
	const subcommand = matchSubcommand(
		argsAfterCommand,
		input.resolved,
		input.registry.globalFlags,
	)
	if (!subcommand.ok) {
		input.onAmbiguousPluginSubcommand?.(subcommand.token)
		return
	}
	const subcommandName = subcommand.name

	const isPluginCommandForwarder = input.commandName === 'plugin'

	let flags: ParsedFlags
	let positionals: string[] = []

	if (isPluginCommandForwarder) {
		const forwarded = forwarderFlags(argsAfterCommand)
		flags = forwarded.flags
		positionals = forwarded.rest
	} else {
		const allFlags = input.registry.resolveFlags(
			input.commandName,
			subcommandName,
		)
		const parsed = parseCommandArgs(
			input.commandName,
			argsAfterCommand,
			allFlags,
			commandArgsOptions(input.commandName, input.resolved),
		)
		if (!parsed) return
		if (reportsStrayPluginArgs(input.commandName, input.resolved, subcommandName, parsed)) {
			return
		}
		flags = parsed.flags
		positionals = withoutSubcommandName(parsed.positionals, subcommandName)
	}

	const gf = typedFlags(flags, [...GLOBAL_FLAGS, TABLE_FLAG] as const)
	const jsonMode = gf['--json'] === true
	const tableScope = await resolvePluginTableScope({
		schemaGlobs: input.config.schema,
		tableSelector: gf['--table'],
	})

	const pluginName = input.resolved.pluginName ?? input.commandName
	const pluginCommandName = subcommandName ?? input.commandName

	if (pluginName !== 'core') {
		try {
			await input.pluginRuntime.runOnConfigLoaded({
				command: input.commandName,
				config: input.config,
				configPath: input.configPath,
				tableScope,
				flags,
			})
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			if (jsonMode) {
				writeStdout(JSON.stringify({ ok: false, error: message }))
			} else {
				console.error(message)
			}
			process.exitCode = 2
			return
		}
	}

	const exitCode = await input.pluginRuntime.runPluginCommand(
		pluginName,
		pluginCommandName,
		{
			config: input.config,
			configPath: input.configPath,
			jsonMode,
			tableScope,
			args: positionals,
			flags,
			print(value) {
				printOutput(value, jsonMode)
			},
		},
	)

	if (exitCode !== 0) process.exitCode = exitCode
}
