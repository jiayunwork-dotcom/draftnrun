import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

/**
 * Release sourcemap handling.
 *
 * Production builds generate sourcemaps only so they can be uploaded to
 * Sentry. The maps must never be published: the delivery directory has to be
 * free of standalone `.map` files from the first emitted file on, and the
 * published JS/CSS must not reference maps.
 *
 * `createSourcemapRelease()` returns two build plugins plus a resolver:
 *
 * - `divertSourcemapsPlugin()` (`enforce: 'post'`) removes every emitted
 *   `.map` asset from the published bundle so it is never written to the
 *   delivery directory. Maps that are already final (e.g. CSS maps) are
 *   moved to a private stash directory right away.
 * - `stashFinalSourcemapsPlugin()` (`enforce: 'pre'`, registered before the
 *   Sentry plugin) stashes the *final* chunk maps. This has to wait for
 *   `writeBundle`: Vite's own `vite:build-import-analysis` plugin rewrites
 *   chunk code and chunk maps in its `generateBundle` (e.g. prepending the
 *   `__vite__mapDeps` preamble), and that hook runs after all user plugins'
 *   `generateBundle`. Its `writeBundle` runs before the Sentry plugin's
 *   `writeBundle` (which performs the upload) because both are `pre`
 *   plugins and this one is registered first.
 * - `resolveStashedSourcemap()` is compatible with the Sentry vite plugin
 *   `sourcemaps.resolveSourceMap` option and lets the debug-id upload find
 *   the stashed map of each published artifact.
 *
 * The stash lives outside any delivery directory and is removed once the
 * build finishes (every `closeBundle` runs after the Sentry upload).
 *
 * `sourcemapPreviewGuardPlugin()` makes `vite preview` answer `.map`
 * requests with 404 instead of serving map contents or the SPA fallback.
 */

const STASH_DIR_SEGMENTS = ['node_modules', '.cache', 'draftnrun-sourcemaps'] as const

export function getSourcemapStashDir(root: string): string {
  return path.join(root, ...STASH_DIR_SEGMENTS)
}

function isMapFile(fileName: string): boolean {
  return fileName.endsWith('.map')
}

function serializeSourcemap(map: unknown): string | undefined {
  if (!map) return undefined
  if (typeof map === 'string') return map
  if (typeof (map as { toString?: unknown }).toString === 'function') {
    const serialized = (map as { toString: () => string }).toString()
    if (serialized && serialized !== '[object Object]') return serialized
  }
  try {
    return JSON.stringify(map)
  } catch {
    return undefined
  }
}

export interface SourcemapRelease {
  /**
   * Vite build plugin (`enforce: 'post'`) that removes emitted `.map` assets
   * from the published bundle so they never land in the delivery directory.
   */
  divertSourcemapsPlugin: () => Plugin
  /**
   * Vite build plugin (`enforce: 'pre'`) that stashes the final chunk maps
   * from its `writeBundle` hook. Must be registered before the Sentry plugin
   * so the stash is complete before the Sentry upload starts.
   */
  stashFinalSourcemapsPlugin: () => Plugin
  /**
   * Resolves the sourcemap of a published build artifact inside the private
   * stash. Compatible with the Sentry vite plugin `sourcemaps.resolveSourceMap`
   * option.
   */
  resolveStashedSourcemap: (artifactPath: string) => string | undefined
}

export function createSourcemapRelease(): SourcemapRelease {
  // Shared between the build plugins and the Sentry `resolveSourceMap` hook,
  // which all run in the same build process.
  const state: { stashDir?: string; outDir?: string } = {}

  function writeStashedMap(fileName: string, source: string | Uint8Array): void {
    if (!state.stashDir) return
    const stashedPath = path.join(state.stashDir, fileName)

    fs.mkdirSync(path.dirname(stashedPath), { recursive: true })
    fs.writeFileSync(stashedPath, source)
  }

  function divertSourcemapsPlugin(): Plugin {
    return {
      name: 'draftnrun:divert-sourcemaps',
      apply: 'build',
      enforce: 'post',
      configResolved(config) {
        state.stashDir = getSourcemapStashDir(config.root)
      },
      buildStart() {
        // Drop maps a previous (possibly crashed) build may have left behind.
        if (state.stashDir) fs.rmSync(state.stashDir, { recursive: true, force: true })
      },
      generateBundle(outputOptions, bundle) {
        const outDir = outputOptions.dir ? path.resolve(outputOptions.dir) : undefined
        if (!state.stashDir || !outDir) return
        state.outDir = outDir
        for (const fileName of Object.keys(bundle)) {
          if (!isMapFile(fileName)) continue
          const artifact = bundle[fileName.slice(0, -'.map'.length)]
          if (artifact?.type !== 'chunk') {
            // Not a chunk map (e.g. a CSS map): already final, stash it now.
            const asset = bundle[fileName]

            writeStashedMap(fileName, asset.type === 'asset' ? asset.source : asset.code)
          }
          // Chunk maps are still being rewritten by Vite's
          // `vite:build-import-analysis` generateBundle (which runs after all
          // user plugins); they are stashed from the finalized chunks in the
          // `writeBundle` hook of stashFinalSourcemapsPlugin. Either way the
          // map asset leaves the published bundle here.
          delete bundle[fileName]
        }
      },
      closeBundle() {
        // Runs after the Sentry upload (a `writeBundle` hook): drop the stash.
        if (state.stashDir) fs.rmSync(state.stashDir, { recursive: true, force: true })
      },
    }
  }

  function stashFinalSourcemapsPlugin(): Plugin {
    return {
      name: 'draftnrun:stash-final-sourcemaps',
      apply: 'build',
      enforce: 'pre',
      writeBundle(outputOptions, bundle) {
        const outDir = outputOptions.dir ? path.resolve(outputOptions.dir) : undefined
        if (!state.stashDir || !outDir) return
        state.outDir = outDir
        for (const item of Object.values(bundle)) {
          if (item.type !== 'chunk' || !item.map) continue
          const source = serializeSourcemap(item.map)
          if (source != null) writeStashedMap(`${item.fileName}.map`, source)
        }
      },
    }
  }

  function resolveStashedSourcemap(artifactPath: string): string | undefined {
    const { outDir, stashDir } = state
    if (!outDir || !stashDir) return undefined
    const relativePath = path.relative(outDir, artifactPath)
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) return undefined
    const stashedPath = path.join(stashDir, `${relativePath}.map`)
    return fs.existsSync(stashedPath) ? stashedPath : undefined
  }

  return { divertSourcemapsPlugin, stashFinalSourcemapsPlugin, resolveStashedSourcemap }
}

export function sourcemapPreviewGuardPlugin(): Plugin {
  return {
    name: 'draftnrun:sourcemap-preview-guard',
    configurePreviewServer(server) {
      // Registered before Vite's static and SPA-fallback middlewares, so map
      // requests never leak map contents or the app shell.
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0]
        if (!isMapFile(pathname)) {
          next()
          return
        }
        res.statusCode = 404
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        if (req.method === 'HEAD') res.end()
        else res.end('Not found\n')
      })
    },
  }
}
