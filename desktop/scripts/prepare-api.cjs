const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..');
const tmpDeployDir = path.join(desktopDir, '.tmp-api-deploy');
const resourcesApiDir = path.join(desktopDir, 'resources-api');

function listPackagesInNodeModules(nmDir) {
  const result = [];
  if (!fs.existsSync(nmDir)) return result;

  for (const item of fs.readdirSync(nmDir)) {
    if (item === '.pnpm' || item === '.bin') continue;
    const full = path.join(nmDir, item);
    if (item.startsWith('@')) {
      let subItems = [];
      try { subItems = fs.readdirSync(full); } catch { continue; }
      for (const sub of subItems) {
        result.push({ name: `${item}/${sub}`, fullPath: path.join(full, sub) });
      }
    } else {
      result.push({ name: item, fullPath: full });
    }
  }
  return result;
}

function getRealPackageMeta(pkgPath) {
  const realPath = fs.realpathSync(pkgPath);
  const parts = realPath.split(path.sep);
  const idx = parts.lastIndexOf('.pnpm');
  const entryKey = idx !== -1 && parts[idx + 1] ? parts[idx + 1] : realPath;
  return { realPath, entryKey };
}

function runPnpmDeploy() {
  fs.rmSync(tmpDeployDir, { recursive: true, force: true });
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'cmd.exe' : 'pnpm';
  const args = isWin
    ? ['/d', '/s', '/c', 'pnpm', '--filter', '@imput/cobalt-api', '--no-optional', 'deploy', '--prod', tmpDeployDir]
    : ['--filter', '@imput/cobalt-api', '--no-optional', 'deploy', '--prod', tmpDeployDir];

  console.log('[prepare-api] Running pnpm deploy --prod...');
  execFileSync(cmd, args, { cwd: repoRoot, stdio: 'inherit', windowsHide: true });
}

function buildIsolatedNodeModules(srcNodeModules, destNodeModules) {
  const pnpmDir = path.join(srcNodeModules, '.pnpm');
  const entries = new Map(); // entryKey -> { name, realPath, deps: Map<depName, targetEntryKey> }
  const entryKeyByRealPath = new Map();

  for (const entry of fs.readdirSync(pnpmDir)) {
    const nmDir = path.join(pnpmDir, entry, 'node_modules');
    if (!fs.existsSync(nmDir)) continue;

    let ownName = null;
    let ownRealPath = null;
    const depLinks = new Map();

    for (const { name, fullPath } of listPackagesInNodeModules(nmDir)) {
      const stat = fs.lstatSync(fullPath);
      if (!stat.isSymbolicLink()) {
        ownName = name;
        ownRealPath = fullPath;
      } else {
        const meta = getRealPackageMeta(fullPath);
        depLinks.set(name, meta.entryKey);
      }
    }

    if (ownName && ownRealPath) {
      entries.set(entry, { name: ownName, realPath: ownRealPath, deps: depLinks });
      entryKeyByRealPath.set(fs.realpathSync(ownRealPath), entry);
    }
  }

  fs.rmSync(destNodeModules, { recursive: true, force: true });
  fs.mkdirSync(destNodeModules, { recursive: true });

  // Track which entryKey is installed at each node_modules folder: nmDir -> Map<pkgName, entryKey>
  const placedAtNm = new Map();
  const queue = []; // { pkgDestDir, entryKey }

  function placePackage(nmDir, pkgName, entryKey) {
    let map = placedAtNm.get(nmDir);
    if (!map) {
      map = new Map();
      placedAtNm.set(nmDir, map);
    }
    if (map.has(pkgName)) return;

    const info = entries.get(entryKey);
    if (!info) return;

    const destPkgDir = path.join(nmDir, ...pkgName.split('/'));
    fs.mkdirSync(path.dirname(destPkgDir), { recursive: true });
    fs.cpSync(info.realPath, destPkgDir, { recursive: true, dereference: true });
    map.set(pkgName, entryKey);
    queue.push({ pkgDestDir: destPkgDir, entryKey });
  }

  // 1. Place all top-level direct dependencies from pnpm deploy
  for (const { name, fullPath } of listPackagesInNodeModules(srcNodeModules)) {
    const real = fs.realpathSync(fullPath);
    const entryKey = entryKeyByRealPath.get(real);
    if (entryKey) {
      placePackage(destNodeModules, name, entryKey);
    } else {
      // Non-.pnpm package (e.g. direct workspace link if any)
      const destPkgDir = path.join(destNodeModules, ...name.split('/'));
      fs.mkdirSync(path.dirname(destPkgDir), { recursive: true });
      fs.cpSync(real, destPkgDir, { recursive: true, dereference: true });
      let map = placedAtNm.get(destNodeModules);
      if (!map) {
        map = new Map();
        placedAtNm.set(destNodeModules, map);
      }
      map.set(name, real);
    }
  }

  // 2. Place remaining unique package names at top-level so tree stays compact
  for (const [entryKey, info] of entries) {
    const topMap = placedAtNm.get(destNodeModules);
    if (!topMap || !topMap.has(info.name)) {
      placePackage(destNodeModules, info.name, entryKey);
    }
  }

  // 3. Resolve any version conflicts via nearest ancestor node_modules
  function resolveFrom(pkgDir, depName) {
    let cur = pkgDir;
    while (true) {
      const nm = path.join(cur, 'node_modules');
      const map = placedAtNm.get(nm);
      if (map && map.has(depName)) {
        return map.get(depName);
      }
      if (cur === path.dirname(destNodeModules)) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  while (queue.length > 0) {
    const { pkgDestDir, entryKey } = queue.shift();
    const info = entries.get(entryKey);
    if (!info) continue;

    for (const [depName, targetEntryKey] of info.deps) {
      if (depName === info.name) continue;
      const resolvedKey = resolveFrom(pkgDestDir, depName);
      if (resolvedKey !== targetEntryKey) {
        placePackage(path.join(pkgDestDir, 'node_modules'), depName, targetEntryKey);
      }
    }
  }
}

function main() {
  try {
    runPnpmDeploy();

    fs.rmSync(resourcesApiDir, { recursive: true, force: true });
    fs.mkdirSync(resourcesApiDir, { recursive: true });

    for (const item of ['src', 'package.json', 'LICENSE', 'README.md']) {
      const srcPath = path.join(tmpDeployDir, item);
      if (fs.existsSync(srcPath)) {
        fs.cpSync(srcPath, path.join(resourcesApiDir, item), { recursive: true, dereference: true });
      }
    }

    buildIsolatedNodeModules(
      path.join(tmpDeployDir, 'node_modules'),
      path.join(resourcesApiDir, 'node_modules')
    );

    console.log('[prepare-api] Successfully prepared desktop/resources-api');
  } finally {
    fs.rmSync(tmpDeployDir, { recursive: true, force: true });
  }
}

main();
