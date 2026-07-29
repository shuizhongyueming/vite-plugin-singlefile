import { describe, test, expect } from "vitest"
import type { UserConfig } from "vite"
import { viteSingleFile } from "../dist/esm/index.js"

type ModulePreloadOptions = NonNullable<Exclude<NonNullable<UserConfig["build"]>["modulePreload"], boolean>>

const runConfigHook = (pluginOptions: Parameters<typeof viteSingleFile>[0], config: UserConfig = {}): UserConfig => {
	const option = viteSingleFile(pluginOptions)
	const plugins = (Array.isArray(option) ? option : [option]) as Array<{ name?: string; config?: (c: UserConfig) => void }>
	const plugin = plugins.find((p) => p && p.name === "vite:singlefile")
	if (!plugin?.config) throw new Error("vite:singlefile plugin with a config hook not found")
	plugin.config(config)
	return config
}

const getResolveDependencies = (config: UserConfig): NonNullable<ModulePreloadOptions["resolveDependencies"]> => {
	const modulePreload = config.build?.modulePreload
	if (typeof modulePreload !== "object" || typeof modulePreload.resolveDependencies !== "function") {
		throw new Error("build.modulePreload.resolveDependencies was not injected")
	}
	return modulePreload.resolveDependencies
}

const context = { hostId: "index.html", hostType: "html" as const }

describe("excludeInlinedFromPreload", () => {
	test("filters all js/css deps by default (everything gets inlined)", () => {
		const config = runConfigHook({ useRecommendedBuildConfig: false })
		const resolve = getResolveDependencies(config)
		expect(resolve("index", ["assets/index-a1b2.js", "assets/index-a1b2.css"], context)).toEqual([])
	})

	test("only filters deps matching inlinePattern", () => {
		const config = runConfigHook({
			useRecommendedBuildConfig: false,
			inlinePattern: ["**/afg*.css"],
		})
		const resolve = getResolveDependencies(config)
		const deps = ["script/afg-BzzfJDRB.css", "script/event-Cvi_FDvw.js", "script/modal-RW3WL1Hf.css"]
		expect(resolve("index", deps, context)).toEqual(["script/event-Cvi_FDvw.js", "script/modal-RW3WL1Hf.css"])
	})

	test("runs a user-provided resolveDependencies first, then filters", () => {
		const config = runConfigHook(
			{ useRecommendedBuildConfig: false, inlinePattern: ["**/afg*.css"] },
			{
				build: {
					modulePreload: {
						resolveDependencies: (_url, deps) => [...deps, "injected-by-user.js"],
					},
				},
			}
		)
		const resolve = getResolveDependencies(config)
		// The injected js file is not part of the bundle and does not match inlinePattern,
		// but with a non-empty inlinePattern only matching assets are filtered.
		expect(resolve("index", ["script/afg-BzzfJDRB.css"], context)).toEqual(["injected-by-user.js"])
	})

	test("does nothing when the user disabled modulePreload", () => {
		const config = runConfigHook({ useRecommendedBuildConfig: false }, { build: { modulePreload: false } })
		expect(config.build?.modulePreload).toBe(false)
	})

	test("can be opted out", () => {
		const config = runConfigHook({ useRecommendedBuildConfig: false, excludeInlinedFromPreload: false })
		expect(config.build?.modulePreload).toBeUndefined()
	})

	test("preserves other modulePreload options such as polyfill", () => {
		const config = runConfigHook(
			{ useRecommendedBuildConfig: false, excludeInlinedFromPreload: true },
			{ build: { modulePreload: { polyfill: false } } }
		)
		const modulePreload = config.build?.modulePreload
		expect(typeof modulePreload === "object" && modulePreload.polyfill).toBe(false)
		expect(typeof modulePreload === "object" && typeof modulePreload.resolveDependencies).toBe("function")
	})

	test("returns the finalizer plugin alongside the main plugin by default", () => {
		const option = viteSingleFile({ useRecommendedBuildConfig: false }) as Array<{ name?: string }>
		expect(Array.isArray(option)).toBe(true)
		expect(option.map((p) => p.name)).toEqual(["vite:singlefile", "vite:singlefile:preload-deps-finalizer"])
	})

	test("omits the finalizer plugin when opted out", () => {
		const option = viteSingleFile({ useRecommendedBuildConfig: false, excludeInlinedFromPreload: false }) as { name?: string }
		expect(Array.isArray(option)).toBe(false)
		expect(option.name).toBe("vite:singlefile")
	})
})
