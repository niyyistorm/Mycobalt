const fs = require('fs');
const path = require('path');

module.exports = async function afterPack(context) {
  const desktopDir = path.resolve(__dirname, '..');
  const srcNodeModules = path.join(desktopDir, 'resources-api', 'node_modules');
  const destNodeModules = path.join(context.appOutDir, 'resources', 'api', 'node_modules');

  if (!fs.existsSync(srcNodeModules)) {
    throw new Error(`Missing prepared API node_modules at ${srcNodeModules}`);
  }

  console.log(`[after-pack] Copying API node_modules -> ${destNodeModules}`);
  fs.rmSync(destNodeModules, { recursive: true, force: true });
  fs.cpSync(srcNodeModules, destNodeModules, { recursive: true, dereference: true });
};
