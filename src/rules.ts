// What Sweep may delete. Every rule names a directory and, where the name alone is not proof,
// the files that must sit beside it (`markers`). No rule ever removes a folder holding
// git-tracked files. Rules marked `needsGit` match generic names (build, dist, out…) and also
// need the project's .gitignore to ignore the folder.

export type Mode = 'light' | 'full'
export type Kind = 'build' | 'deps' | 'trash'

export type Rule = {
  name: string | RegExp
  kind: Kind
  /** Any of these must exist beside the folder: exact names, or `*.ext`. */
  markers?: readonly string[]
  /** All of these must exist beside the folder. */
  allMarkers?: readonly string[]
  /** Only when the folder's parent has this name (e.g. `.yarn/cache`). */
  parentName?: string
  /** Generic name: delete only inside a git repo whose ignore rules ignore the folder. */
  needsGit?: boolean
  /** The folder itself must contain this file (e.g. a venv's `pyvenv.cfg`). */
  contains?: string
}

export const TRASH_PREFIX = '.orca-sweep-trash-'

const NODE = ['package.json']
const PY = ['pyproject.toml', 'setup.py', 'setup.cfg']
const GRADLE = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']
const DOTNET = ['*.csproj', '*.fsproj', '*.vbproj']
const UNITY = ['Assets', 'ProjectSettings']
const UNREAL = ['*.uproject', '*.uplugin']
const VS = ['*.sln', '*.slnx', '*.vcxproj']

const build = (name: string | RegExp, extra: Omit<Rule, 'name' | 'kind'> = {}): Rule => ({
  name,
  kind: 'build',
  ...extra
})
const deps = (name: string | RegExp, extra: Omit<Rule, 'name' | 'kind'> = {}): Rule => ({
  name,
  kind: 'deps',
  ...extra
})

export const RULES: readonly Rule[] = [
  // Leftovers from an interrupted sweep: always safe, always removed.
  { name: new RegExp('^' + TRASH_PREFIX.replace(/\./g, '\\.')), kind: 'trash' },

  // ── Build output and caches (light) ─────────────────────────────────────────
  // JavaScript / TypeScript
  build('.next', { markers: NODE }),
  build('.nuxt', { markers: NODE }),
  build('.output', { markers: NODE }),
  build('.svelte-kit', { markers: NODE }),
  build('.angular', { markers: NODE }),
  build('.astro', { markers: NODE }),
  build('.docusaurus', { markers: NODE }),
  build('.webpack', { markers: NODE }),
  build('.expo', { markers: NODE }),
  build('.turbo'),
  build('.parcel-cache'),
  build('.nyc_output'),
  build('storybook-static', { markers: NODE }),
  build('.cache', { markers: NODE, needsGit: true }),
  build('coverage', { markers: [...NODE, ...PY, 'go.mod'], needsGit: true }),
  build('dist', { markers: [...NODE, ...PY], needsGit: true }),
  build('out', { markers: [...NODE, ...GRADLE, 'CMakeLists.txt'], needsGit: true }),
  build('build', {
    markers: [...NODE, ...PY, ...GRADLE, 'CMakeLists.txt', 'meson.build', 'pubspec.yaml', 'binding.gyp'],
    needsGit: true
  }),
  // Python
  build('__pycache__'),
  build('.pytest_cache'),
  build('.mypy_cache'),
  build('.ruff_cache'),
  build('.pytype'),
  build('.hypothesis'),
  build('htmlcov'),
  build(/\.egg-info$/),
  // Rust, Java/Scala/Clojure, .NET, Gradle/Android, C/C++, Swift
  build('target', { markers: ['Cargo.toml', 'pom.xml', 'build.sbt', 'project.clj'] }),
  build('bin', { markers: DOTNET }),
  build('obj', { markers: DOTNET }),
  build('.gradle', { markers: [...GRADLE, 'gradlew'] }),
  build('.cxx', { markers: GRADLE }),
  build('.externalNativeBuild', { markers: GRADLE }),
  build(/^cmake-build-/, { markers: ['CMakeLists.txt'] }),
  build('.build', { markers: ['Package.swift'] }),
  build('DerivedData'),
  // Zig, Haskell, Elixir/OCaml/Erlang, Clojure
  build('zig-out', { markers: ['build.zig'] }),
  build('.zig-cache', { markers: ['build.zig'] }),
  build('zig-cache', { markers: ['build.zig'] }),
  build('dist-newstyle', { markers: ['cabal.project', '*.cabal'] }),
  build('_build', { markers: ['mix.exs', 'dune-project', 'rebar.config'] }),
  build('.cpcache', { markers: ['deps.edn'] }),
  // Game engines
  build('.godot', { markers: ['project.godot'] }),
  build('Temp', { allMarkers: UNITY }),
  build('obj', { allMarkers: UNITY }),
  build('Logs', { allMarkers: UNITY }),
  build('Binaries', { markers: UNREAL }),
  build('Intermediate', { markers: UNREAL }),
  // vcpkg (its root holds a .vcpkg-root marker): build trees and package staging are scratch
  build('buildtrees', { markers: ['.vcpkg-root'] }),
  build('packages', { markers: ['.vcpkg-root'] }),
  // Visual Studio C/C++ (platform and configuration folders beside the project or solution)
  ...['x64', 'x86', 'ARM64', 'Win32', 'Debug', 'Release'].map((name) =>
    build(name, { markers: VS, needsGit: true })
  ),
  // Static sites and misc tool caches
  build('.swc', { markers: NODE }),
  build('cache', { parentName: '.vitepress' }),
  build('dist', { parentName: '.vitepress' }),
  build('.sass-cache'),
  build('.jekyll-cache', { markers: ['_config.yml'] }),
  build('_site', { markers: ['_config.yml'], needsGit: true }),
  // Serverless
  build('.serverless', { markers: ['serverless.yml', 'serverless.yaml', 'serverless.ts'] }),
  build('.aws-sam', { markers: ['template.yaml', 'template.yml', 'samconfig.toml'] }),

  // ── Dependencies and heavy caches (full only) ───────────────────────────────
  deps('node_modules'),
  deps('bower_components'),
  deps('jspm_packages'),
  deps('.pnpm-store'),
  deps('cache', { parentName: '.yarn' }),
  deps('unplugged', { parentName: '.yarn' }),
  deps(/^\.?venv/, { contains: 'pyvenv.cfg' }),
  deps(/^\.?(env|virtualenv)$/, { contains: 'pyvenv.cfg' }),
  deps('.tox'),
  deps('.nox'),
  deps('__pypackages__'),
  deps('vendor', { markers: ['composer.json'] }),
  deps('vendor', { markers: ['go.mod'], needsGit: true }),
  deps('Pods', { markers: ['Podfile'] }),
  deps('.dart_tool', { markers: ['pubspec.yaml'] }),
  deps('.stack-work', { markers: ['stack.yaml'] }),
  deps('elm-stuff', { markers: ['elm.json'] }),
  deps('deps', { markers: ['mix.exs'] }),
  deps('_opam'),
  deps('.terraform'),
  deps('downloads', { markers: ['.vcpkg-root'] }), // source archive cache, re-downloaded on demand
  deps('installed', { markers: ['.vcpkg-root'] }),
  deps('vcpkg_installed', { markers: ['vcpkg.json'] }),
  deps('.direnv'),
  deps('.pixi', { markers: ['pixi.toml', 'pyproject.toml'] }),
  deps('packages', { markers: ['*.sln', '*.slnx'], needsGit: true }), // old-style NuGet
  deps('.vs', { markers: [...VS, 'CMakeLists.txt'] }), // IDE cache; can reach gigabytes
  deps('Library', { allMarkers: UNITY }),
  deps('DerivedDataCache', { markers: ['*.uproject'] })
]

/** Folders Sweep never looks inside. */
export const NEVER_ENTER = new Set(['.git', '.hg', '.svn', '.jj'])

function markerPresent(marker: string, siblings: ReadonlySet<string>): boolean {
  if (marker.startsWith('*.')) {
    const ext = marker.slice(1).toLowerCase()
    for (const s of siblings) if (s.toLowerCase().endsWith(ext) && s.length > ext.length) return true
    return false
  }
  return siblings.has(marker)
}

/** Every rule a directory matches on name and siblings, in table order; the caller takes the
 *  first that also passes its async checks (`contains`, git). */
export function matchRules(
  dirName: string,
  parentName: string,
  siblings: ReadonlySet<string>
): Rule[] {
  return RULES.filter((rule) => {
    const nameOk = typeof rule.name === 'string' ? rule.name === dirName : rule.name.test(dirName)
    if (!nameOk) return false
    if (rule.parentName && rule.parentName !== parentName) return false
    if (rule.markers && !rule.markers.some((m) => markerPresent(m, siblings))) return false
    if (rule.allMarkers && !rule.allMarkers.every((m) => markerPresent(m, siblings))) return false
    return true
  })
}

export function modeIncludes(mode: Mode, kind: Kind): boolean {
  return kind !== 'deps' || mode === 'full'
}
