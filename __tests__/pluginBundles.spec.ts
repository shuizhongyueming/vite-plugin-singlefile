import { describe, test, expect } from "vitest"
import { parseAst } from "rollup/parseAst"
import { viteSingleFile } from "../dist/esm/index.js"

const ctx = { info: () => {}, warn: () => {}, parse: (code: string) => parseAst(code) }
// The normal-order and post-order generateBundle hooks receive the same normalized
// output options object (verified on Vite 5 and Vite 8), so tests share one too.
const options = {}

const htmlAsset = (fileName: string, source: string) => ({ type: "asset", fileName, source })
const cssAsset = (fileName: string, source: string) => ({ type: "asset", fileName, source })
const jsChunk = (fileName: string, code: string) => ({ type: "chunk", fileName, code })

const chunkWithTable = (table: string, calls: string[]) =>
	`const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=[${table}])))=>i.map(i=>d[i]);` + calls.map((c) => `__vite__mapDeps([${c}])`).join(";")

const getPlugins = (options?: Parameters<typeof viteSingleFile>[0]) => {
	const [main, finalizer] = viteSingleFile({ useRecommendedBuildConfig: false, ...options }) as any[]
	return { main, finalizer }
}

describe("plugin generateBundle integration", () => {
	test("removeViteModuleLoader does not fake an inline for scripts without a tag", () => {
		const { main, finalizer } = getPlugins({ removeViteModuleLoader: true })
		const bundle: Record<string, unknown> = {
			"index.html": htmlAsset(
				"index.html",
				`<script type="module" crossorigin>(function(){console.log("loader")})();</script>` +
					`<script type="module" crossorigin src="./entry.js"></script>`
			),
			"entry.js": jsChunk("entry.js", `console.log("entry")`),
			"lazy.js": jsChunk("lazy.js", `console.log("lazy")`),
		}
		main.generateBundle.call(ctx, options, bundle)

		// entry.js had a tag and was inlined + deleted; lazy.js had no tag and must survive.
		expect(bundle["entry.js"]).toBeUndefined()
		expect(bundle["lazy.js"]).toBeDefined()
		const html = (bundle["index.html"] as { source: string }).source
		expect(html).toContain(`console.log("entry")`)
		expect(html).not.toContain(`console.log("loader")`)

		// The finalizer must keep preload deps for lazy.js (still a real file) and drop entry.js.
		bundle["event.js"] = jsChunk("event.js", chunkWithTable(`"entry.js","lazy.js"`, ["0", "1"]))
		finalizer.generateBundle.handler.call(ctx, options, bundle)
		const code = (bundle["event.js"] as { code: string }).code
		expect(code).toContain(`m.f=["lazy.js"]`)
		expect(code).toContain("__vite__mapDeps([0])")
		expect(code).not.toContain('"entry.js"')
	})

	test("inlined-asset state is scoped to its own bundle (multi-output / watch rebuild)", () => {
		const { main, finalizer } = getPlugins()
		const table = chunkWithTable(`"style.css","lazy.js"`, ["0,1"])
		// Each output gets its own normalized options object; the two hooks of the same
		// output share it.
		const optionsA = {}
		const optionsB = {}

		const bundleA: Record<string, unknown> = {
			"index.html": htmlAsset("index.html", `<link rel="stylesheet" href="./style.css">`),
			"style.css": cssAsset("style.css", `.a { color: red }`),
			"lazy.js": jsChunk("lazy.js", `console.log("lazy")`),
			"event.js": jsChunk("event.js", table),
		}
		// Same filenames, but this bundle's HTML does not link the css.
		const bundleB: Record<string, unknown> = {
			"index.html": htmlAsset("index.html", `<html><body>no css link here</body></html>`),
			"style.css": cssAsset("style.css", `.a { color: red }`),
			"lazy.js": jsChunk("lazy.js", `console.log("lazy")`),
			"event.js": jsChunk("event.js", table),
		}

		main.generateBundle.call(ctx, optionsA, bundleA)
		main.generateBundle.call(ctx, optionsB, bundleB)

		// bundleB: style.css was never inlined, so it stays in the bundle and in the table.
		expect(bundleB["style.css"]).toBeDefined()
		finalizer.generateBundle.handler.call(ctx, optionsB, bundleB)
		expect((bundleB["event.js"] as { code: string }).code).toContain("style.css")

		// bundleA: style.css was inlined, so it is removed from the table.
		expect(bundleA["style.css"]).toBeUndefined()
		finalizer.generateBundle.handler.call(ctx, optionsA, bundleA)
		const codeA = (bundleA["event.js"] as { code: string }).code
		expect(codeA).toContain(`m.f=["lazy.js"]`)
		expect(codeA).not.toContain("style.css")
	})
})
