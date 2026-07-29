import { UserConfig, Plugin, PluginOption, version as viteVersion } from "vite"
import type { OutputChunk, OutputAsset, OutputOptions } from "rollup"
import micromatch from "micromatch"

export type Config = {
	// Modifies the Vite build config to make this plugin work well. See `_useRecommendedBuildConfig`
	// in the plugin implementation for more details on how this works.

	//
	// @default true
	useRecommendedBuildConfig?: boolean
	// Remove the unused Vite module loader. Safe to do since all JS is inlined by this plugin.
	//
	// @default false
	removeViteModuleLoader?: boolean
	// Optionally, only inline assets that match one or more glob patterns.
	//
	// @default []
	inlinePattern?: string[]
	// Optionally, delete inlined assets preventing them from being output.
	//
	// @default true
	deleteInlinedFiles?: boolean
	// If you need to override anything specific in the recommended build config, pass a sparse
	// object here. For example, use `{ base: "/" }` to override the default "./" base path for
	// non-inlined public files.
	overrideConfig?: Partial<UserConfig>
	// Remove inlined assets from the module preload dependency lists Vite bakes into the bundle.
	// Inlined assets are already part of the HTML, so preloading them at runtime is redundant —
	// and the requests 404 when `deleteInlinedFiles` is true. Assets that will be inlined (all
	// JS/CSS, or those matching `inlinePattern`) are filtered out of every preload dependency
	// list via `build.modulePreload.resolveDependencies`; a user-provided `resolveDependencies`
	// is still honored and runs first.
	//
	// @default true
	excludeInlinedFromPreload?: boolean
}

const defaultConfig = { useRecommendedBuildConfig: true, removeViteModuleLoader: false, deleteInlinedFiles: true, excludeInlinedFromPreload: true }

export function replaceScript(html: string, scriptFilename: string, scriptCode: string, removeViteModuleLoader = false): string {
	const f = scriptFilename.replaceAll(".", "\\.")
	const reScript = new RegExp(`<script([^>]*?) src="(?:[^"]*?/)?${f}"([^>]*)></script>`)
	const preloadMarker = /"?__VITE_PRELOAD__"?/g
	const newCode = scriptCode.replace(preloadMarker, "void 0").replace(/<(\/script>|!--)/g, "\\x3C$1")
	const inlined = html.replace(reScript, (_, beforeSrc, afterSrc) => `<script${beforeSrc}${afterSrc}>${newCode.trim()}</script>`)
	return removeViteModuleLoader ? _removeViteModuleLoader(inlined) : inlined
}

export function replaceCss(html: string, scriptFilename: string, scriptCode: string): string {
	const f = scriptFilename.replaceAll(".", "\\.")
	const reStyle = new RegExp(`<link([^>]*?) href="(?:[^"]*?/)?${f}"([^>]*)>`)
	const newCode = scriptCode.replace(`@charset "UTF-8";`, "")
	const inlined = html.replace(reStyle, (_, beforeSrc, afterSrc) => `<style${beforeSrc}${afterSrc}>${newCode.trim()}</style>`)
	return inlined
}

const isJsFile = /\.[mc]?js$/
const isCssFile = /\.css$/
const isHtmlFile = /\.html?$/

// The `__vite__mapDeps` helper and its dependency table are baked into chunks by Vite's own
// build-import-analysis plugin, which runs AFTER user plugins in normal hook order. They also
// cannot be adjusted through `build.modulePreload.resolveDependencies` (Vite deliberately
// never passes CSS deps to that function for dynamic imports). The only way to see the final
// table is a `generateBundle` hook with `order: "post"`, which Rollup runs after every
// normal-order `generateBundle`, including Vite's.
//
// The rewrite below locates the helper table and its call sites through a real parser
// (PluginContext.parse, available in both Rollup and Rolldown) instead of regular
// expressions, so call-site lookalikes inside strings, comments or member expressions can
// never be mistaken for the real thing. The helper emitted since Vite 5 looks like:
//   const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["a.js","b.css"])))=>i.map(i=>d[i]);

// Minimal ESTree-ish node shape used by the rewrite; compatible with both Rollup's
// PluginContext.parse (acorn) and Rolldown's (oxc).
type AstNode = {
	type: string
	start?: number
	end?: number
	[key: string]: unknown
}

const walkAst = (node: unknown, visit: (node: AstNode) => void): void => {
	if (!node || typeof node !== "object") return
	if (Array.isArray(node)) {
		for (const item of node) walkAst(item, visit)
		return
	}
	const n = node as AstNode
	if (typeof n.type === "string") visit(n)
	for (const key of Object.keys(n)) {
		if (key === "loc" || key === "range") continue
		walkAst(n[key], visit)
	}
}

// Deps in the `__vite__mapDeps` table are outDir-relative bundle paths for an absolute base,
// but runtime URLs relative to the importing chunk when `base` is relative ("./" or "").
// Normalizes both forms to an outDir-relative bundle path; returns null for anything that
// cannot be resolved safely (absolute URLs, protocol URLs, paths escaping the outDir).
export function normalizeMapDepUrl(dep: string, hostFileName: string): string | null {
	if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(dep) || dep.startsWith("/") || dep.startsWith("data:")) return null
	const segments = dep.startsWith("./") || dep.startsWith("../") ? [...hostFileName.split("/").slice(0, -1), ...dep.split("/")] : dep.split("/")
	const parts: string[] = []
	for (const seg of segments) {
		if (seg === "" || seg === ".") continue
		if (seg === "..") {
			if (parts.length === 0) return null
			parts.pop()
		} else {
			parts.push(seg)
		}
	}
	return parts.length > 0 ? parts.join("/") : null
}

// Matches the member expression that reads or writes the dependency table inside Vite's
// helper template: `m.f`, where `m` is the helper function itself and `f` its deps field.
const isHelperDepsMember = (node: unknown): boolean => {
	const n = node as AstNode | undefined | null
	if (!n || n.type !== "MemberExpression" || n.computed) return false
	const object = n.object as AstNode | undefined
	const property = n.property as AstNode | undefined
	return !!object && object.type === "Identifier" && object.name === "m" && !!property && property.type === "Identifier" && property.name === "f"
}

// Extracts the dependency table from a `__vite__mapDeps` variable declarator, but only when
// it matches the exact helper structure Vite has emitted since Vite 5:
//   (i, m=__vite__mapDeps, d=(m.f||(m.f=[...]))) => i.map(i=>d[i])
// Returns null for anything else — this rewrite must never touch a merely similar shape.
// Also returns the self-reference node (`m=__vite__mapDeps`), which is a legitimate use of
// the name alongside the declarator id and genuine call-site callees.
const extractViteMapDepsTable = (declarator: AstNode): { table: AstNode; selfReference: AstNode } | null => {
	const init = declarator.init as AstNode | undefined | null
	if (!init || init.type !== "ArrowFunctionExpression" || !Array.isArray(init.params) || init.params.length !== 3) return null
	const [paramI, paramM, paramD] = init.params as AstNode[]
	if (!paramI || paramI.type !== "Identifier" || paramI.name !== "i") return null
	if (
		!paramM ||
		paramM.type !== "AssignmentPattern" ||
		(paramM.left as AstNode)?.type !== "Identifier" ||
		(paramM.left as AstNode)?.name !== "m" ||
		(paramM.right as AstNode)?.type !== "Identifier" ||
		(paramM.right as AstNode)?.name !== "__vite__mapDeps"
	) {
		return null
	}
	if (!paramD || paramD.type !== "AssignmentPattern" || (paramD.left as AstNode)?.type !== "Identifier" || (paramD.left as AstNode)?.name !== "d") return null
	const logical = paramD.right as AstNode | undefined | null
	if (!logical || logical.type !== "LogicalExpression" || logical.operator !== "||" || !isHelperDepsMember(logical.left)) return null
	const assignment = logical.right as AstNode | undefined | null
	if (!assignment || assignment.type !== "AssignmentExpression" || assignment.operator !== "=" || !isHelperDepsMember(assignment.left)) return null
	const table = assignment.right as AstNode | undefined | null
	if (!table || table.type !== "ArrayExpression") return null
	// The body must be exactly `i.map(i=>d[i])` — anything else is not Vite's helper.
	const body = init.body as AstNode | undefined | null
	if (!body || body.type !== "CallExpression" || !Array.isArray(body.arguments) || body.arguments.length !== 1) return null
	const callee = body.callee as AstNode | undefined | null
	if (!callee || callee.type !== "MemberExpression" || callee.computed) return null
	const calleeObject = callee.object as AstNode | undefined
	const calleeProperty = callee.property as AstNode | undefined
	if (!calleeObject || calleeObject.type !== "Identifier" || calleeObject.name !== "i") return null
	if (!calleeProperty || calleeProperty.type !== "Identifier" || calleeProperty.name !== "map") return null
	const callback = body.arguments[0] as AstNode
	if (!callback || callback.type !== "ArrowFunctionExpression" || !Array.isArray(callback.params) || callback.params.length !== 1) return null
	const callbackParam = callback.params[0] as AstNode
	if (!callbackParam || callbackParam.type !== "Identifier" || callbackParam.name !== "i") return null
	const callbackBody = callback.body as AstNode | undefined | null
	if (!callbackBody || callbackBody.type !== "MemberExpression" || !callbackBody.computed) return null
	const indexObject = callbackBody.object as AstNode | undefined
	const indexProperty = callbackBody.property as AstNode | undefined
	if (!indexObject || indexObject.type !== "Identifier" || indexObject.name !== "d") return null
	if (!indexProperty || indexProperty.type !== "Identifier" || indexProperty.name !== "i") return null
	return { table, selfReference: paramM.right as AstNode }
}

// Removes every dependency known to be inlined into the HTML from the `__vite__mapDeps` table
// in `code` and remaps the index lists at all call sites accordingly. `hostFileName` is the
// bundle path of the chunk being rewritten, used to resolve relative dep URLs; `parse` is an
// ESTree-compatible parser (PluginContext.parse). Returns `code` unchanged unless the whole
// structure is understood exactly — exactly one top-level helper matching Vite's template, a
// plain string-literal table, and only genuine standalone call expressions with in-range
// integer indexes (any other use of the name, including shadowed bindings, aborts). This
// rewrites an internal Vite implementation detail, so it must fail safe and never break output.
export function removeInlinedFromViteMapDeps(code: string, hostFileName: string, inlinedAssets: ReadonlySet<string>, parse: (code: string) => unknown): string {
	let ast: unknown
	try {
		ast = parse(code)
	} catch {
		return code
	}
	const program = ast as AstNode
	if (!program || program.type !== "Program" || !Array.isArray(program.body)) return code

	// Vite emits the helper as a top-level const in each chunk that needs it. Require exactly
	// one top-level declaration of the name, in its own `const` statement, matching the
	// template exactly.
	let helperCount = 0
	let helperDeclarator: AstNode | null = null
	let tableNode: AstNode | null = null
	let selfReference: AstNode | null = null
	for (const stmt of program.body as AstNode[]) {
		if (stmt.type !== "VariableDeclaration" || stmt.kind !== "const" || !Array.isArray(stmt.declarations) || stmt.declarations.length !== 1) continue
		for (const declarator of stmt.declarations as AstNode[]) {
			const id = declarator.id as AstNode | undefined
			if (!id || id.type !== "Identifier" || id.name !== "__vite__mapDeps") continue
			helperCount++
			helperDeclarator = declarator
			const extracted = extractViteMapDepsTable(declarator)
			tableNode = extracted ? extracted.table : null
			selfReference = extracted ? extracted.selfReference : null
		}
	}
	if (helperCount !== 1 || !helperDeclarator || !tableNode || !selfReference) return code

	// Collect every standalone call of the name, then apply an identifier whitelist: the only
	// legitimate occurrences of `__vite__mapDeps` are the helper's declarator id, its default
	// parameter self-reference, and the callees of validated direct calls. Any other
	// occurrence of the name — alias, indirect call, shadow binding, object key — means the
	// code is not fully understood and is returned unchanged.
	let invalid = false
	const allowedIdentifiers = new Set<AstNode>([(helperDeclarator as AstNode).id as AstNode, selfReference])
	const callArgNodes: AstNode[] = []
	walkAst(ast, (node) => {
		if (invalid) return
		if (node.type !== "CallExpression") return
		const callee = node.callee as AstNode | undefined
		if (!callee || callee.type !== "Identifier" || callee.name !== "__vite__mapDeps") return
		const args = node.arguments as unknown
		if (!Array.isArray(args) || args.length !== 1 || (args[0] as AstNode)?.type !== "ArrayExpression") {
			invalid = true
			return
		}
		allowedIdentifiers.add(callee)
		callArgNodes.push(args[0] as AstNode)
	})
	if (invalid) return code
	walkAst(ast, (node) => {
		if (invalid) return
		if (node.type === "Identifier" && node.name === "__vite__mapDeps" && !allowedIdentifiers.has(node)) invalid = true
	})
	if (invalid) return code

	const tableElements = (tableNode as AstNode).elements as unknown
	if (!Array.isArray(tableElements)) return code
	// The table must be plain string literals. Vite may emit runtime expressions here
	// (experimental.renderBuiltUrl), which cannot be rewritten safely.
	const deps: string[] = []
	for (const el of tableElements) {
		const e = el as AstNode | null
		if (!e || e.type !== "Literal" || typeof e.value !== "string") return code
		deps.push(e.value as string)
	}
	const callLists: number[][] = []
	for (const arg of callArgNodes) {
		const els = arg.elements as unknown
		if (!Array.isArray(els)) return code
		const list: number[] = []
		for (const el of els) {
			const e = el as AstNode | null
			if (!e || e.type !== "Literal" || typeof e.value !== "number" || !Number.isInteger(e.value) || e.value < 0 || e.value >= deps.length) return code
			list.push(e.value as number)
		}
		callLists.push(list)
	}
	// Every dep must be normalizable to a bundle path before any rewriting happens.
	const normalized = deps.map((d) => normalizeMapDepUrl(d, hostFileName))
	if (normalized.some((n) => n === null)) return code

	const removed = new Set<number>()
	normalized.forEach((n, i) => {
		if (inlinedAssets.has(n as string)) removed.add(i)
	})
	if (removed.size === 0) return code

	const remapIndex = (i: number): number | null => {
		if (removed.has(i)) return null
		let shift = 0
		for (const r of removed) if (r < i) shift++
		return i - shift
	}
	const table = tableNode as AstNode
	const edits: { start: number; end: number; text: string }[] = [
		{ start: table.start as number, end: table.end as number, text: JSON.stringify(deps.filter((_, i) => !removed.has(i))) },
	]
	callArgNodes.forEach((arg, k) => {
		const mapped = callLists[k].map(remapIndex).filter((i): i is number => i !== null)
		edits.push({ start: arg.start as number, end: arg.end as number, text: `[${mapped.join(",")}]` })
	})
	if (edits.some((e) => !Number.isInteger(e.start) || !Number.isInteger(e.end) || e.start >= e.end)) return code
	edits.sort((a, b) => b.start - a.start)
	let result = code
	for (const e of edits) {
		result = result.slice(0, e.start) + e.text + result.slice(e.end)
	}
	return result
}

export function viteSingleFile({
	useRecommendedBuildConfig = true,
	removeViteModuleLoader = false,
	inlinePattern = [],
	deleteInlinedFiles = true,
	overrideConfig = {},
	excludeInlinedFromPreload = true,
}: Config = defaultConfig): PluginOption {
	// Modifies the Vite build config to make this plugin work well.
	const _useRecommendedBuildConfig = (config: UserConfig) => {
		if (!config.build) config.build = {}
		// Ensures that even very large assets are inlined in your JavaScript.
		config.build.assetsInlineLimit = () => true
		// Avoid warnings about large chunks.
		config.build.chunkSizeWarningLimit = 100000000
		// Emit all CSS as a single file, which `vite-plugin-singlefile` can then inline.
		config.build.cssCodeSplit = false
		// We need relative path to support any static files in public folder,
		// which are copied to ${build.outDir} by vite.
		config.base = "./"
		// Make generated files in ${build.outDir}'s root, instead of default ${build.outDir}/assets.
		// Then the embedded resources can be loaded by relative path.
		config.build.assetsDir = ""

		if (!config.build.rollupOptions) config.build.rollupOptions = {}
		if (!config.build.rollupOptions.output) config.build.rollupOptions.output = {}

		const viteMajor = parseInt(viteVersion.split(".")[0], 10)
		const updateOutputOptions = (out: OutputOptions) => {
			// Ensure that as many resources as possible are inlined.
			// Vite 8+ (Rolldown) uses codeSplitting:false; earlier versions use inlineDynamicImports:true
			if (viteMajor >= 8) {
				;(out as OutputOptions & { codeSplitting: boolean }).codeSplitting = false
			} else {
				out.inlineDynamicImports = true
			}
		}

		if (Array.isArray(config.build.rollupOptions.output)) {
			for (const o of config.build.rollupOptions.output) updateOutputOptions(o as OutputOptions)
		} else {
			updateOutputOptions(config.build.rollupOptions.output as OutputOptions)
		}

		Object.assign(config, overrideConfig)
	}

	// Assets that will be inlined into the HTML must not stay in the module preload dependency
	// lists: the HTML no longer references them by URL, so at runtime Vite's `__vitePreload`
	// would request them needlessly (and get a 404 when `deleteInlinedFiles` removed them).
	// Composes with a user-provided `resolveDependencies`, which runs first.
	const _excludeInlinedFromPreloadDeps = (config: UserConfig) => {
		if (!config.build) config.build = {}
		const modulePreload = config.build.modulePreload
		// The user disabled module preload entirely; there is nothing to filter.
		if (modulePreload === false) return
		const userResolveDependencies = typeof modulePreload === "object" ? modulePreload.resolveDependencies : undefined
		const isInlinedAsset = (dep: string) =>
			(isJsFile.test(dep) || isCssFile.test(dep)) && (inlinePattern.length === 0 || micromatch.isMatch(dep, inlinePattern))
		config.build.modulePreload = {
			...(typeof modulePreload === "object" ? modulePreload : {}),
			resolveDependencies: (url, deps, context) => {
				const resolved = userResolveDependencies ? userResolveDependencies(url, deps, context) : deps
				return resolved.filter((dep) => !isInlinedAsset(dep))
			},
		}
	}

	// Bundle paths of assets that were actually inlined into an HTML file, scoped to the output
	// they were inlined in. Pattern matching alone is not proof — replaceScript/replaceCss only
	// inline an asset when its tag is present — so the inliner records every successful
	// replacement and the finalizer below only strips preload deps for assets in the same
	// output's set. Keyed by the normalized output options object: verified to be shared
	// between the normal-order and post-order generateBundle hooks on both Vite 5 (Rollup)
	// and Vite 8 (Rolldown), unlike the bundle object, which Rolldown wraps per hook.
	const inlinedAssetsByOutput = new WeakMap<object, Set<string>>()

	const singleFilePlugin: Plugin = {
		name: "vite:singlefile",
		config: (config: UserConfig) => {
			if (useRecommendedBuildConfig) _useRecommendedBuildConfig(config)
			if (excludeInlinedFromPreload) _excludeInlinedFromPreloadDeps(config)
		},
		enforce: "post",
		generateBundle(options: object, bundle: Record<string, unknown>) {
			const warnNotInlined = (filename: string) => this.info(`NOTE: asset not inlined: ${filename}`)
			this.info("\n")
			const inlinedAssets = new Set<string>()
			inlinedAssetsByOutput.set(options, inlinedAssets)
			const files = {
				html: [] as string[],
				css: [] as string[],
				js: [] as string[],
				other: [] as string[],
			}
			for (const i of Object.keys(bundle)) {
				if (isHtmlFile.test(i)) {
					files.html.push(i)
				} else if (isCssFile.test(i)) {
					files.css.push(i)
				} else if (isJsFile.test(i)) {
					files.js.push(i)
				} else {
					files.other.push(i)
				}
			}
			const bundlesToDelete = [] as string[]
			for (const name of files.html) {
				const htmlChunk = bundle[name] as OutputAsset
				let replacedHtml = htmlChunk.source as string
				let inlinedAnyScript = false
				for (const filename of files.js) {
					if (inlinePattern.length && !micromatch.isMatch(filename, inlinePattern)) {
						warnNotInlined(filename)
						continue
					}
					const jsChunk = bundle[filename] as OutputChunk
					if (jsChunk.code != null) {
						// Replace without touching the module loader first: _removeViteModuleLoader
						// would change the HTML even when this script's tag is absent, faking a
						// successful inline. The loader is removed once below, if anything inlined.
						const nextHtml = replaceScript(replacedHtml, jsChunk.fileName, jsChunk.code, false)
						if (nextHtml !== replacedHtml) {
							this.info(`Inlining: ${filename}`)
							inlinedAssets.add(filename)
							bundlesToDelete.push(filename)
							replacedHtml = nextHtml
							inlinedAnyScript = true
						}
					}
				}
				if (removeViteModuleLoader && inlinedAnyScript) {
					replacedHtml = _removeViteModuleLoader(replacedHtml)
				}
				for (const filename of files.css) {
					if (inlinePattern.length && !micromatch.isMatch(filename, inlinePattern)) {
						warnNotInlined(filename)
						continue
					}
					const cssChunk = bundle[filename] as OutputAsset
					const nextHtml = replaceCss(replacedHtml, cssChunk.fileName, cssChunk.source as string)
					if (nextHtml !== replacedHtml) {
						this.info(`Inlining: ${filename}`)
						inlinedAssets.add(filename)
						bundlesToDelete.push(filename)
						replacedHtml = nextHtml
					}
				}
				htmlChunk.source = replacedHtml
			}
			if (deleteInlinedFiles) {
				for (const name of bundlesToDelete) {
					delete bundle[name]
				}
			}
			for (const name of files.other) {
				warnNotInlined(name)
			}
		},
	}

	// Vite bakes the `__vite__mapDeps` tables used for dynamic-import preloading in its own
	// build-import-analysis plugin, which runs after user plugins in normal hook order.
	// A generateBundle hook with order "post" runs after every normal-order generateBundle
	// (including Vite's), so this finalizer sees the final tables and fixes chunk.code in
	// memory — nothing is rewritten on disk. Note that normal-order hooks of other plugins
	// (and post-order hooks registered before this one) still see the pre-fix code; plugins
	// that depend on the final chunk code must run after this finalizer or read the files
	// in writeBundle/closeBundle.
	const preloadDepsFinalizer: Plugin = {
		name: "vite:singlefile:preload-deps-finalizer",
		enforce: "post",
		generateBundle: {
			order: "post",
			handler(options: { sourcemap?: boolean | "inline" | "hidden" }, bundle: Record<string, unknown>) {
				if (options.sourcemap) {
					this.warn(
						"vite-plugin-singlefile: excludeInlinedFromPreload cannot rewrite __vite__mapDeps tables when sourcemaps are enabled; " +
							"if deleteInlinedFiles removed the inlined files, dynamic-import preloading will 404. Consider deleteInlinedFiles: false."
					)
					return
				}
				const inlinedAssets = inlinedAssetsByOutput.get(options)
				if (!inlinedAssets || inlinedAssets.size === 0) return
				for (const [fileName, chunk] of Object.entries(bundle)) {
					if (!isJsFile.test(fileName) || (chunk as { type?: string }).type !== "chunk") continue
					const outputChunk = chunk as OutputChunk
					const updated = removeInlinedFromViteMapDeps(outputChunk.code, outputChunk.fileName, inlinedAssets, (code) => this.parse(code))
					if (updated !== outputChunk.code) {
						outputChunk.code = updated
						this.info(`Removed inlined assets from preload dependencies: ${fileName}`)
					}
				}
			},
		},
	}

	return excludeInlinedFromPreload ? [singleFilePlugin, preloadDepsFinalizer] : singleFilePlugin
}

// Optionally remove the Vite module loader since it's no longer needed because this plugin has inlined all code.
// This assumes that the Module Loader is (1) the FIRST function declared in the module, (2) an IIFE, (4) is within
// a script with no unexpected attribute values, and (5) that the containing script is the first script tag that
// matches the above criteria. Changes to the SCRIPT tag especially could break this again in the future. It should
// work whether `minify` is enabled or not.
// Update example:
// https://github.com/richardtallent/vite-plugin-singlefile/issues/57#issuecomment-1263950209
const _removeViteModuleLoader = (html: string) =>
	html.replace(/(<script type="module" crossorigin>\s*)\(function(?: polyfill)?\(\)\s*\{[\s\S]*?\}\)\(\);/, '<script type="module">')
