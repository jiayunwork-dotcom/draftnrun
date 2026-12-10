// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { type Plugin, type PreviewServer, build, preview } from 'vite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSourcemapRelease, getSourcemapStashDir, sourcemapPreviewGuardPlugin } from '../sourcemap-release'

// Regression tests for the release sourcemap handling:
// - the delivery directory must never contain standalone `.map` files and the
//   published JS/CSS must not reference maps, while the maps stay available
//   for the Sentry upload from a private stash;
// - `vite preview` must answer `.map` requests with 404 instead of serving
//   map contents or the SPA fallback.

type AnyHook = (...args: never[]) => unknown

function hookOf(plugin: Plugin, name: string): AnyHook {
  const hook = (plugin as unknown as Record<string, unknown>)[name]
  return (typeof hook === 'function' ? hook : (hook as { handler: AnyHook }).handler) as AnyHook
}

describe('createSourcemapRelease', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemap-release-'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  function makeBundle() {
    const chunk = {
      type: 'chunk',
      fileName: 'assets/index-abc.js',
      code: 'console.log(1)',
      map: { toString: () => '{"version":3,"mappings":"STALE"}' },
    }

    const bundle = {
      'assets/index-abc.js': chunk,
      'assets/index-abc.js.map': {
        type: 'asset',
        fileName: 'assets/index-abc.js.map',
        source: '{"version":3,"mappings":"STALE"}',
      },
      'assets/style-abc.css': { type: 'asset', fileName: 'assets/style-abc.css', source: 'body{}' },
      'assets/style-abc.css.map': {
        type: 'asset',
        fileName: 'assets/style-abc.css.map',
        source: '{"version":3,"mappings":"CSS"}',
      },
      'index.html': { type: 'asset', fileName: 'index.html', source: '<html></html>' },
    }

    return { bundle: bundle as never, chunk }
  }

  it('keeps standalone maps out of the published bundle and stashes the final maps for Sentry', () => {
    const release = createSourcemapRelease()
    const divert = release.divertSourcemapsPlugin()
    const stashFinal = release.stashFinalSourcemapsPlugin()
    const outDir = path.join(root, 'dist')
    const stashDir = getSourcemapStashDir(root)

    hookOf(divert, 'configResolved')({ root } as never)
    hookOf(divert, 'buildStart')()

    const { bundle, chunk } = makeBundle()

    hookOf(divert, 'generateBundle')({ dir: outDir } as never, bundle)

    // No standalone map remains in the published bundle; site files untouched.
    expect(Object.keys(bundle).filter(f => f.endsWith('.map'))).toEqual([])
    expect(Object.keys(bundle).sort()).toEqual(['assets/index-abc.js', 'assets/style-abc.css', 'index.html'].sort())

    // Non-chunk maps (e.g. CSS) are stashed immediately with their exact content.
    expect(fs.readFileSync(path.join(stashDir, 'assets/style-abc.css.map'), 'utf8')).toBe(
      '{"version":3,"mappings":"CSS"}'
    )
    // Chunk maps are not stashed yet: Vite's build-import-analysis plugin
    // rewrites chunk code and chunk maps after all user generateBundle hooks.
    expect(fs.existsSync(path.join(stashDir, 'assets/index-abc.js.map'))).toBe(false)

    // Simulate vite:build-import-analysis prepending the __vite__mapDeps
    // preamble and recomputing the chunk map in its own generateBundle hook.
    chunk.code = `const __vite__mapDeps=()=>[];\n${chunk.code}`
    chunk.map = { toString: () => '{"version":3,"mappings":"FINAL"}' }

    hookOf(stashFinal, 'writeBundle')({ dir: outDir } as never, bundle)

    // The stashed chunk map is the final map, not the stale generateBundle-time one.
    expect(fs.readFileSync(path.join(stashDir, 'assets/index-abc.js.map'), 'utf8')).toBe(
      '{"version":3,"mappings":"FINAL"}'
    )

    // The resolver wired to the Sentry plugin finds the stashed maps.
    expect(release.resolveStashedSourcemap(path.join(outDir, 'assets/index-abc.js'))).toBe(
      path.join(stashDir, 'assets/index-abc.js.map')
    )
    expect(release.resolveStashedSourcemap(path.join(outDir, 'assets/style-abc.css'))).toBe(
      path.join(stashDir, 'assets/style-abc.css.map')
    )
    expect(release.resolveStashedSourcemap(path.join(outDir, 'assets/missing.js'))).toBeUndefined()
    expect(release.resolveStashedSourcemap(path.join(root, 'elsewhere.js'))).toBeUndefined()

    // The stash is dropped once the build is done.
    hookOf(divert, 'closeBundle')()
    expect(fs.existsSync(stashDir)).toBe(false)
  })

  it('removes maps left behind by a previous build', () => {
    const release = createSourcemapRelease()
    const divert = release.divertSourcemapsPlugin()

    hookOf(divert, 'configResolved')({ root } as never)

    const stashDir = getSourcemapStashDir(root)

    fs.mkdirSync(stashDir, { recursive: true })
    fs.writeFileSync(path.join(stashDir, 'stale.js.map'), '{}')

    hookOf(divert, 'buildStart')()
    expect(fs.existsSync(path.join(stashDir, 'stale.js.map'))).toBe(false)
  })
})

describe('sourcemapPreviewGuardPlugin', () => {
  function createMiddleware() {
    const plugin = sourcemapPreviewGuardPlugin()
    const middlewares: ((...args: never[]) => void)[] = []

    hookOf(
      plugin,
      'configurePreviewServer'
    )({
      middlewares: { use: (mw: (...args: never[]) => void) => middlewares.push(mw) },
    } as never)
    return middlewares[0]
  }

  function mockResponse() {
    return {
      statusCode: 200,
      headers: {} as Record<string, string>,
      body: undefined as string | undefined,
      setHeader(name: string, value: string) {
        this.headers[name] = value
      },
      end(body?: string) {
        this.body = body
      },
    }
  }

  it.each([
    ['GET', '/assets/index-abc.js.map'],
    ['GET', '/assets/index-abc.js.map?v=123'],
    ['GET', '/assets/missing.js.map'],
    ['HEAD', '/assets/index-abc.js.map'],
    ['HEAD', '/assets/missing.js.map?x=1'],
  ])('answers 404 without map or app content for %s %s', (method, url) => {
    const middleware = createMiddleware()
    const res = mockResponse()
    let passedThrough = false
    middleware({ url, method } as never, res as never, () => {
      passedThrough = true
    })

    expect(passedThrough).toBe(false)
    expect(res.statusCode).toBe(404)
    expect(res.body ?? '').not.toContain('<html')
    expect(res.body ?? '').not.toContain('"mappings"')
    if (method === 'HEAD') expect(res.body).toBeUndefined()
  })

  it.each(['/', '/org/some-org/projects/123', '/assets/index-abc.js', '/assets/index-abc.css', '/favicon.svg'])(
    'lets %s through to the site',
    url => {
      const middleware = createMiddleware()
      const res = mockResponse()
      let passedThrough = false
      middleware({ url, method: 'GET' } as never, res as never, () => {
        passedThrough = true
      })

      expect(passedThrough).toBe(true)
      expect(res.statusCode).toBe(200)
    }
  )
})

describe('release build and preview integration', () => {
  let fixtureRoot: string

  function listFiles(dir: string): string[] {
    const files: string[] = []

    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const entryPath = path.join(current, entry.name)
        if (entry.isDirectory()) walk(entryPath)
        else files.push(path.relative(dir, entryPath))
      }
    }

    walk(dir)
    return files.sort()
  }

  async function buildFixture(outDir: string) {
    const release = createSourcemapRelease()

    await build({
      root: fixtureRoot,
      configFile: false,
      logLevel: 'silent',
      plugins: [release.stashFinalSourcemapsPlugin(), release.divertSourcemapsPlugin()],
      build: { sourcemap: 'hidden', outDir, emptyOutDir: true },
    })
    return release
  }

  beforeEach(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemap-release-fixture-'))
    fs.mkdirSync(path.join(fixtureRoot, 'src'))
    fs.writeFileSync(
      path.join(fixtureRoot, 'index.html'),
      '<!doctype html><html><head><title>fixture</title></head><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>'
    )
    fs.writeFileSync(
      path.join(fixtureRoot, 'src/main.ts'),
      "import './style.css'\nexport const msg = 'hello'\nconsole.log(msg)\nimport('./lazy').then(m => m.lazyFn())\n"
    )
    fs.writeFileSync(path.join(fixtureRoot, 'src/lazy.ts'), "export function lazyFn() { console.log('lazy') }\n")
    fs.writeFileSync(path.join(fixtureRoot, 'src/style.css'), 'body { color: red; }\n')
  })

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true })
  })

  it.each(['dist', 'custom-dist'])(
    'delivers a complete site without any sourcemap (%s)',
    async outDir => {
      await buildFixture(outDir)

      const dir = path.join(fixtureRoot, outDir)
      const files = listFiles(dir)

      // The delivery has the homepage, local scripts and styles (including the
      // lazy chunk) and no standalone maps at all.
      expect(files).toContain('index.html')

      const jsFiles = files.filter(f => f.endsWith('.js'))
      const cssFiles = files.filter(f => f.endsWith('.css'))

      expect(jsFiles.length).toBeGreaterThanOrEqual(2)
      expect(cssFiles.length).toBeGreaterThanOrEqual(1)
      expect(files.some(f => f.endsWith('.map'))).toBe(false)

      // Published JS/CSS contains neither mapping data nor mapping addresses.
      for (const file of [...jsFiles, ...cssFiles]) {
        expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toContain('sourceMappingURL')
      }

      // Nothing is left behind in the private stash either.
      expect(fs.existsSync(getSourcemapStashDir(fixtureRoot))).toBe(false)
    },
    60000
  )

  it.each(['dist', 'custom-dist'])(
    'preview serves the site but 404s any map request (%s)',
    async outDir => {
      await buildFixture(outDir)

      const dir = path.join(fixtureRoot, outDir)
      const jsFile = listFiles(dir).find(f => f.startsWith('assets/') && f.endsWith('.js'))
      const cssFile = listFiles(dir).find(f => f.startsWith('assets/') && f.endsWith('.css'))

      expect(jsFile).toBeDefined()
      expect(cssFile).toBeDefined()

      // Even a synthetic map planted next to the script must not be served.
      fs.writeFileSync(path.join(dir, `${jsFile}.map`), '{"version":3,"sources":["synthetic.ts"],"mappings":"AAAA"}')

      let server: PreviewServer | undefined
      try {
        server = await preview({
          root: fixtureRoot,
          configFile: false,
          logLevel: 'silent',
          plugins: [sourcemapPreviewGuardPlugin()],
          build: { outDir },
          preview: { port: 0 },
        })

        const address = server.httpServer.address()

        const baseUrl =
          address && typeof address === 'object'
            ? `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`
            : undefined

        expect(baseUrl).toBeDefined()

        const home = await fetch(`${baseUrl}/`)

        expect(home.status).toBe(200)
        expect(await home.text()).toContain('<div id="app">')

        expect((await fetch(`${baseUrl}/${jsFile}`)).status).toBe(200)
        expect((await fetch(`${baseUrl}/${cssFile}`)).status).toBe(200)

        // The SPA fallback keeps serving the app shell for app routes.
        const appRoute = await fetch(`${baseUrl}/org/some-org/projects/123`)

        expect(appRoute.status).toBe(200)
        expect(await appRoute.text()).toContain('<div id="app">')

        // GET and HEAD on the script's map address or a missing map address,
        // with or without query string, are 404 and leak neither map content
        // nor the app shell.
        for (const mapPath of [`/${jsFile}.map`, `/${jsFile}.map?v=1`, '/assets/missing.js.map?x=1']) {
          const res = await fetch(`${baseUrl}${mapPath}`)

          expect(res.status).toBe(404)

          const body = await res.text()

          expect(body).not.toContain('<div id="app">')
          expect(body).not.toContain('"mappings"')
        }
        const head = await fetch(`${baseUrl}/${jsFile}.map`, { method: 'HEAD' })

        expect(head.status).toBe(404)
      } finally {
        await server?.close()
      }
    },
    60000
  )
})
