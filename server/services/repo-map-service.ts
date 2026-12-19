import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, posix as pathPosix, relative } from 'node:path';
import { rankDocumentsBm25 } from '../lib/bm25.js';
import { fileMatchesOwnedPaths } from '../engine/scope-guard.js';

export interface RepoFileSymbols {
  path: string;
  language: string;
  exports: string[];
  routes: string[];
  imports: string[];
  importedBy: string[];
  lineCount: number;
}

export interface RepoMapResult {
  workingDir: string;
  gitHead: string | null;
  astMode: 'typescript' | 'regex';
  fileCount: number;
  symbolCount: number;
  routeCount: number;
  importEdgeCount: number;
  markdown: string;
  files: RepoFileSymbols[];
  generatedAt: string;
  writtenPath: string | null;
}

type TsModuleLike = typeof import('typescript');
let tsCompiler: TsModuleLike | null = null;
const tsLoadPromise: Promise<boolean> = import('typescript')
  .then((m) => {
    tsCompiler = (m as unknown as { default?: TsModuleLike }).default ?? m;
    return Boolean(tsCompiler);
  })
  .catch(() => {
    tsCompiler = null;
    return false;
  });

/** Await optional TypeScript Compiler API warm-up (falls back cleanly to regex when absent) */
export function ensureRepoMapAstReady(): Promise<boolean> {
  return tsLoadPromise;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-server',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  '.agentflow',
  '.turbo',
  '.cache',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

const CODE_EXTENSIONS: Record<string, string> = {
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.mts': 'ts',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
};

const MAX_FILES_DEFAULT = 600;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 32;
const PRIORITY_SOURCE_DIRS = new Set(['src', 'server', 'app', 'lib', 'packages', 'api', 'core', 'components', 'mcp']);

interface CacheEntry {
  headSha: string | null;
  astMode: 'typescript' | 'regex';
  computedAt: number;
  result: RepoMapResult;
}

const repoMapCache = new Map<string, CacheEntry>();

function setRepoMapCacheEntry(key: string, entry: CacheEntry): void {
  if (repoMapCache.has(key)) {
    repoMapCache.delete(key);
  } else if (repoMapCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = repoMapCache.keys().next().value;
    if (oldestKey !== undefined) {
      repoMapCache.delete(oldestKey);
    }
  }
  repoMapCache.set(key, entry);
}

function tryGitHead(workingDir: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: workingDir,
      stdio: 'pipe',
    }).toString().trim() || null;
  } catch {
    return null;
  }
}

function walkSourceFiles(rootDir: string, maxFiles: number): string[] {
  const results: string[] = [];
  const queue: string[] = [rootDir];

  while (queue.length > 0 && results.length < maxFiles) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => {
      const aPrio = a.isDirectory() && PRIORITY_SOURCE_DIRS.has(a.name) ? 0 : 1;
      const bPrio = b.isDirectory() && PRIORITY_SOURCE_DIRS.has(b.name) ? 0 : 1;
      if (aPrio !== bPrio) return aPrio - bPrio;
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.name.startsWith('.') && entry.name !== '.env.example') {
        if (entry.isDirectory()) continue;
      }
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          queue.push(join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!(ext in CODE_EXTENSIONS)) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      results.push(join(dir, entry.name));
    }
  }

  return results;
}

interface RawExtractedFile {
  exports: string[];
  routes: string[];
  rawImports: string[];
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

/** Real TypeScript Compiler API AST extractor for TS/TSX/JS/JSX files (symbols, signatures, routes, imports) */
function extractTsJsSymbolsAst(
  ts: TsModuleLike,
  relPath: string,
  content: string,
  language: string,
): RawExtractedFile {
  const scriptKind = language === 'tsx'
    ? ts.ScriptKind.TSX
    : language === 'jsx'
      ? ts.ScriptKind.JSX
      : language === 'js'
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const exports = new Set<string>();
  const routes = new Set<string>();
  const rawImports = new Set<string>();

  const hasExportModifier = (node: import('typescript').Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  };

  const formatParams = (params: import('typescript').NodeArray<import('typescript').ParameterDeclaration>): string => {
    const names = params.slice(0, 4).map((p) => p.name.getText(sf));
    return params.length > 4 ? `${names.join(', ')}, ...` : names.join(', ');
  };

  const visit = (node: import('typescript').Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      rawImports.add(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      rawImports.add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      // Dynamic import('...')
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length >= 1
        && ts.isStringLiteral(node.arguments[0]!)
      ) {
        rawImports.add(node.arguments[0]!.text);
      }
      // Express / Fastify / Hono route registration: router.get('/path', ...) or app.post('/path', ...)
      if (ts.isPropertyAccessExpression(node.expression)) {
        const objText = node.expression.expression.getText(sf);
        const method = node.expression.name.text.toLowerCase();
        if (
          (objText === 'router' || objText === 'app')
          && HTTP_METHODS.has(method)
          && node.arguments.length >= 1
          && (ts.isStringLiteral(node.arguments[0]!) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]!))
        ) {
          routes.add(`${method.toUpperCase()} ${node.arguments[0]!.text}`);
        }
      }
    }

    if (hasExportModifier(node)) {
      if (ts.isFunctionDeclaration(node) && node.name) {
        const sig = `${node.name.text}(${formatParams(node.parameters)})`;
        exports.add(`function ${sig}`);
      } else if (ts.isClassDeclaration(node) && node.name) {
        const methods = node.members
          .filter((m): m is import('typescript').MethodDeclaration => ts.isMethodDeclaration(m) && ts.isIdentifier(m.name))
          .map((m) => m.name.getText(sf))
          .filter((n) => !n.startsWith('_'))
          .slice(0, 4);
        exports.add(methods.length > 0 ? `class ${node.name.text} {${methods.join(', ')}}` : `class ${node.name.text}`);
      } else if (ts.isInterfaceDeclaration(node)) {
        exports.add(`interface ${node.name.text}`);
      } else if (ts.isTypeAliasDeclaration(node)) {
        exports.add(`type ${node.name.text}`);
      } else if (ts.isEnumDeclaration(node)) {
        exports.add(`enum ${node.name.text}`);
      } else if (ts.isVariableStatement(node)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            exports.add(`const ${decl.name.text}`);
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const spec of node.exportClause.elements) {
        exports.add(`export ${spec.name.text}`);
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  return {
    exports: Array.from(exports).slice(0, 28),
    routes: Array.from(routes).slice(0, 24),
    rawImports: Array.from(rawImports),
  };
}

function extractTsJsSymbolsRegex(content: string): RawExtractedFile {
  const exports = new Set<string>();
  const routes = new Set<string>();
  const rawImports = new Set<string>();

  const declRe = /^[ \t]*export\s+(?:default\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(content)) !== null) {
    exports.add(`${m[1]} ${m[2]}`);
  }

  const routeRe = /\b(?:router|app)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/g;
  while ((m = routeRe.exec(content)) !== null) {
    routes.add(`${m[1]!.toUpperCase()} ${m[2]}`);
  }

  const impRe = /(?:import|export)\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g;
  while ((m = impRe.exec(content)) !== null) {
    if (m[1]) rawImports.add(m[1]);
  }

  return {
    exports: Array.from(exports).slice(0, 28),
    routes: Array.from(routes).slice(0, 24),
    rawImports: Array.from(rawImports),
  };
}

function extractPythonSymbols(content: string): RawExtractedFile {
  const exports = new Set<string>();
  const routes = new Set<string>();
  const rawImports = new Set<string>();

  const declRe = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(content)) !== null) {
    if (!m[2]!.startsWith('_')) {
      exports.add(`${m[1]} ${m[2]}`);
    }
  }

  const routeRe = /@(?:app|router)\.(get|post|put|patch|delete|route)\s*\(\s*['"]([^'"]+)['"]/g;
  while ((m = routeRe.exec(content)) !== null) {
    routes.add(`${m[1]!.toUpperCase()} ${m[2]}`);
  }

  const pyImpRe = /^\s*from\s+(\.[A-Za-z0-9_.]*)\s+import\b/gm;
  while ((m = pyImpRe.exec(content)) !== null) {
    if (m[1]) rawImports.add(m[1]);
  }

  return {
    exports: Array.from(exports).slice(0, 24),
    routes: Array.from(routes).slice(0, 20),
    rawImports: Array.from(rawImports),
  };
}

function extractGoRustSymbols(content: string, language: string): RawExtractedFile {
  const exports = new Set<string>();
  const re = language === 'go'
    ? /^(func|type)\s+(?:\([^)]+\)\s+)?([A-Z][A-Za-z0-9_]*)/gm
    : /^pub\s+(?:async\s+)?(fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    exports.add(`${m[1]} ${m[2]}`);
  }
  return { exports: Array.from(exports).slice(0, 24), routes: [], rawImports: [] };
}

const RESOLVE_CANDIDATE_EXTS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.py'];

/** Resolve a TS/JS/Python/alias import specifier against the indexed repo file set */
function resolveRepoImportTarget(
  fromRelPath: string,
  specifier: string,
  fileSet: Set<string>,
  language?: string,
): string | null {
  let baseCandidate: string | null = null;

  if (language === 'python' && specifier.startsWith('.')) {
    const dotMatch = specifier.match(/^(\.+)(.*)$/);
    if (!dotMatch) return null;
    const dotCount = dotMatch[1]!.length;
    const rest = dotMatch[2]!.replace(/\./g, '/');
    const fromDir = dirname(fromRelPath).replace(/\\/g, '/');
    const upLevels = dotCount > 1 ? Array.from({ length: dotCount - 1 }, () => '..').join('/') : '';
    const parts = [fromDir === '.' ? '' : fromDir, upLevels, rest].filter(Boolean);
    const joined = parts.length === 0 ? '.' : pathPosix.normalize(parts.join('/'));
    if (joined === '..' || joined.startsWith('../')) return null;
    baseCandidate = joined;
  } else if (specifier.startsWith('.')) {
    const fromDir = dirname(fromRelPath).replace(/\\/g, '/');
    const joined = pathPosix.normalize(fromDir === '.' ? specifier : `${fromDir}/${specifier}`);
    if (joined === '..' || joined.startsWith('../')) return null;
    baseCandidate = joined;
  } else if (specifier.startsWith('@/')) {
    baseCandidate = pathPosix.normalize(`src/${specifier.slice(2)}`);
  } else {
    return null;
  }

  if (baseCandidate !== '.' && fileSet.has(baseCandidate)) return baseCandidate;

  if (baseCandidate !== '.') {
    // Node ESM TypeScript imports write `./foo.js` -> resolve to `./foo.ts` / `./foo.tsx`
    const strippedExt = baseCandidate.replace(/\.(mjs|cjs|js|jsx)$/i, '');
    if (strippedExt !== baseCandidate) {
      for (const ext of ['.ts', '.tsx', '.mts', '.js', '.jsx']) {
        const candidate = `${strippedExt}${ext}`;
        if (fileSet.has(candidate)) return candidate;
      }
    }

    for (const ext of RESOLVE_CANDIDATE_EXTS) {
      const candidate = `${baseCandidate}${ext}`;
      if (fileSet.has(candidate)) return candidate;
    }
  }

  for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
    const idxCandidate = baseCandidate === '.' ? `index${ext}` : `${baseCandidate}/index${ext}`;
    if (fileSet.has(idxCandidate)) return idxCandidate;
  }

  if (language === 'python') {
    const pyInit = baseCandidate === '.' ? '__init__.py' : `${baseCandidate}/__init__.py`;
    if (fileSet.has(pyInit)) return pyInit;
  }

  return null;
}

function formatRepoMapMarkdown(
  files: RepoFileSymbols[],
  gitHead: string | null,
  astMode: 'typescript' | 'regex',
  importEdgeCount: number,
  maxChars: number,
): string {
  const lines: string[] = [
    `# Repository Symbol & Dependency Map${gitHead ? ` (${gitHead})` : ''} [${astMode.toUpperCase()} AST]`,
    `Indexed ${files.length} source file(s), ${importEdgeCount} internal import edge(s). Use exact exported signatures and check reverse callers (usedBy) before changing shared contracts.`,
    '',
  ];

  // Prioritize hub modules (high reverse importers), API route files, and rich symbol exports
  const sorted = [...files].sort((a, b) => {
    const scoreA = a.importedBy.length * 4 + a.routes.length * 3 + a.exports.length;
    const scoreB = b.importedBy.length * 4 + b.routes.length * 3 + b.exports.length;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.path.localeCompare(b.path);
  });

  let totalLen = lines.join('\n').length;
  let included = 0;

  for (const f of sorted) {
    if (f.exports.length === 0 && f.routes.length === 0 && f.importedBy.length === 0) continue;
    const parts: string[] = [];
    if (f.importedBy.length > 0) {
      parts.push(`usedBy: ${f.importedBy.length}`);
    }
    if (f.routes.length > 0) {
      parts.push(`routes: ${f.routes.slice(0, 8).join(', ')}`);
    }
    if (f.exports.length > 0) {
      parts.push(`exports: ${f.exports.slice(0, 12).join(', ')}`);
    }
    if (f.imports.length > 0) {
      parts.push(`imports: ${f.imports.slice(0, 4).join(', ')}`);
    }
    const line = `- \`${f.path}\` (${f.lineCount}L) — ${parts.join(' | ')}`;
    if (totalLen + line.length + 1 > maxChars) {
      const remaining = sorted.length - included;
      if (remaining > 0) {
        lines.push(`- ... (${remaining} additional files omitted for token budget)`);
      }
      break;
    }
    lines.push(line);
    totalLen += line.length + 1;
    included += 1;
  }

  return lines.join('\n');
}

/**
 * Scan a workspace and produce a structured AST symbol, API route, and bidirectional
 * import/caller dependency graph (cached by git HEAD + options).
 * Optionally writes `.agentflow/REPO_MAP.md` so all CLI agents can inspect it directly.
 */
export function generateRepoMap(
  workingDir: string,
  options?: { writeFile?: boolean; forceRefresh?: boolean; maxFiles?: number; maxChars?: number },
): RepoMapResult {
  const astMode: 'typescript' | 'regex' = tsCompiler ? 'typescript' : 'regex';

  if (!workingDir || !existsSync(workingDir)) {
    return {
      workingDir,
      gitHead: null,
      astMode,
      fileCount: 0,
      symbolCount: 0,
      routeCount: 0,
      importEdgeCount: 0,
      markdown: '# Repository Symbol Map\nWorkspace directory does not exist yet.',
      files: [],
      generatedAt: new Date().toISOString(),
      writtenPath: null,
    };
  }

  const maxFiles = options?.maxFiles ?? MAX_FILES_DEFAULT;
  const maxChars = options?.maxChars ?? 6500;
  const cacheKey = `${workingDir}|${maxFiles}|${maxChars}`;
  const gitHead = tryGitHead(workingDir);
  const cached = repoMapCache.get(cacheKey);
  if (
    !options?.forceRefresh
    && cached
    && cached.headSha === gitHead
    && cached.astMode === astMode
    && Date.now() - cached.computedAt < 30_000
  ) {
    setRepoMapCacheEntry(cacheKey, cached);
    if (options?.writeFile && !cached.result.writtenPath) {
      cached.result.writtenPath = writeRepoMapFile(workingDir, cached.result.markdown);
    }
    return cached.result;
  }

  const absFiles = walkSourceFiles(workingDir, maxFiles);
  const parsedFiles: RepoFileSymbols[] = [];
  const rawImportsByPath = new Map<string, string[]>();

  for (const absPath of absFiles) {
    try {
      const st = statSync(absPath);
      if (st.size > MAX_FILE_BYTES) continue;
      const content = readFileSync(absPath, 'utf-8');
      const ext = extname(absPath).toLowerCase();
      const language = CODE_EXTENSIONS[ext] ?? 'text';
      const relPath = relative(workingDir, absPath).replace(/\\/g, '/');
      const lineCount = content.split('\n').length;

      let extracted: RawExtractedFile;
      if (language === 'python') {
        extracted = extractPythonSymbols(content);
      } else if (language === 'go' || language === 'rust') {
        extracted = extractGoRustSymbols(content, language);
      } else if (tsCompiler) {
        try {
          extracted = extractTsJsSymbolsAst(tsCompiler, relPath, content, language);
        } catch {
          extracted = extractTsJsSymbolsRegex(content);
        }
      } else {
        extracted = extractTsJsSymbolsRegex(content);
      }

      rawImportsByPath.set(relPath, extracted.rawImports);
      parsedFiles.push({
        path: relPath,
        language,
        exports: extracted.exports,
        routes: extracted.routes,
        imports: [],
        importedBy: [],
        lineCount,
      });
    } catch {
      // Skip unreadable files cleanly
    }
  }

  // Build bidirectional import/caller graph across indexed files
  const fileMap = new Map(parsedFiles.map((f) => [f.path, f]));
  const fileSet = new Set(fileMap.keys());
  let importEdgeCount = 0;

  for (const f of parsedFiles) {
    const rawSpecs = rawImportsByPath.get(f.path) ?? [];
    const resolvedSet = new Set<string>();
    for (const spec of rawSpecs) {
      const target = resolveRepoImportTarget(f.path, spec, fileSet, f.language);
      if (target && target !== f.path && !resolvedSet.has(target)) {
        resolvedSet.add(target);
        f.imports.push(target);
        fileMap.get(target)?.importedBy.push(f.path);
        importEdgeCount += 1;
      }
    }
  }

  const markdown = formatRepoMapMarkdown(parsedFiles, gitHead, astMode, importEdgeCount, maxChars);
  const symbolCount = parsedFiles.reduce((sum, f) => sum + f.exports.length, 0);
  const routeCount = parsedFiles.reduce((sum, f) => sum + f.routes.length, 0);
  const writtenPath = options?.writeFile ? writeRepoMapFile(workingDir, markdown) : null;

  const result: RepoMapResult = {
    workingDir,
    gitHead,
    astMode,
    fileCount: parsedFiles.length,
    symbolCount,
    routeCount,
    importEdgeCount,
    markdown,
    files: parsedFiles,
    generatedAt: new Date().toISOString(),
    writtenPath,
  };

  setRepoMapCacheEntry(cacheKey, {
    headSha: gitHead,
    astMode,
    computedAt: Date.now(),
    result,
  });

  return result;
}

function writeRepoMapFile(workingDir: string, markdown: string): string | null {
  try {
    const dir = join(workingDir, '.agentflow');
    mkdirSync(dir, { recursive: true });
    const outPath = join(dir, 'REPO_MAP.md');
    writeFileSync(outPath, `${markdown}\n`, 'utf-8');
    return outPath;
  } catch {
    return null;
  }
}

/**
 * Produce a compact, task-focused slice of the Repo-Map ranked by:
 *  1) Direct `ownedPaths` affinity
 *  2) 1-hop import dependencies & reverse callers (`importedBy`) of owned files (blast-radius awareness!)
 *  3) BM25 semantic relevance against task name & prompt
 */
export function buildRepoMapSliceForTask(
  workingDir: string,
  input: {
    taskName: string;
    prompt: string;
    ownedPaths?: string[];
    maxChars?: number;
  },
): string {
  const map = generateRepoMap(workingDir, { writeFile: false });
  if (map.files.length === 0) return '';

  const maxChars = input.maxChars ?? 2600;
  const ownedPaths = input.ownedPaths ?? [];

  const nonEmpty = map.files.filter(
    (f) => f.exports.length > 0 || f.routes.length > 0 || f.importedBy.length > 0 || f.imports.length > 0,
  );
  const byPath = new Map(map.files.map((f) => [f.path, f]));
  const ownedFiles = ownedPaths.length > 0
    ? map.files.filter((f) => fileMatchesOwnedPaths(f.path, ownedPaths))
    : [];
  if (nonEmpty.length === 0 && ownedFiles.length === 0) return '';
  const ownedSet = new Set(ownedFiles.map((f) => f.path));

  // Collect 1-hop dependencies and reverse callers of owned files so agents never break downstream consumers
  const neighborFiles: RepoFileSymbols[] = [];
  const neighborSet = new Set<string>();
  for (const ofile of ownedFiles) {
    for (const rel of [...ofile.imports, ...ofile.importedBy]) {
      if (ownedSet.has(rel) || neighborSet.has(rel)) continue;
      const target = byPath.get(rel);
      if (target) {
        neighborSet.add(rel);
        neighborFiles.push(target);
      }
    }
  }

  const ranked = rankDocumentsBm25(
    `${input.taskName}\n${input.prompt}\n${ownedPaths.join(' ')}`,
    nonEmpty.map((f) => ({
      item: f,
      text: `${f.path} ${f.exports.join(' ')} ${f.routes.join(' ')} ${f.imports.join(' ')}`,
      boost: ownedSet.has(f.path)
        ? 2.2
        : neighborSet.has(f.path)
          ? 1.6
          : f.routes.length > 0
            ? 1.2
            : 1.0,
    })),
    { limit: 24 },
  ).map((r) => r.item);

  const selected: RepoFileSymbols[] = [];
  const seen = new Set<string>();
  for (const f of [...ownedFiles, ...neighborFiles.slice(0, 8), ...ranked]) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    selected.push(f);
  }

  if (selected.length === 0) return '';

  const lines: string[] = [
    `## Live Repository AST & Dependency Map (${map.fileCount} files, ${map.symbolCount} exports, ${map.importEdgeCount} edges)`,
    'Reuse existing exported signatures and respect reverse callers (usedBy) before modifying shared modules:',
  ];
  let len = lines.join('\n').length;

  for (const f of selected) {
    const parts: string[] = [];
    if (f.importedBy.length > 0) parts.push(`usedBy: ${f.importedBy.slice(0, 3).join(', ')}${f.importedBy.length > 3 ? ` (+${f.importedBy.length - 3})` : ''}`);
    if (f.routes.length > 0) parts.push(`routes: ${f.routes.slice(0, 6).join(', ')}`);
    if (f.exports.length > 0) parts.push(`exports: ${f.exports.slice(0, 10).join(', ')}`);
    if (f.imports.length > 0) parts.push(`imports: ${f.imports.slice(0, 4).join(', ')}`);
    const line = parts.length > 0 ? `- \`${f.path}\` — ${parts.join(' | ')}` : `- \`${f.path}\``;
    if (len + line.length + 1 > maxChars) break;
    lines.push(line);
    len += line.length + 1;
  }

  return lines.join('\n');
}
