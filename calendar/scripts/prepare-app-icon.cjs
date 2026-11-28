const { writeFile } = require('node:fs/promises');
const path = require('node:path');
const { generateImageAsync, generateImageBackgroundAsync, compositeImagesAsync } = require('@expo/image-utils');

// Keep the supplied artwork intact. Square padding also protects it from
// circular launcher masks; adaptive foregrounds need additional safe-area room.
async function main() {
  const projectRoot = path.resolve(__dirname, '..');
  const background = await generateImageBackgroundAsync({ width: 1024, height: 1024, backgroundColor: '#ffffff' });
  for (const [name, size] of [['app-icon.png', 864], ['app-icon-foreground.png', 640]]) {
    const { source: foreground } = await generateImageAsync({ projectRoot }, {
      src: path.join(projectRoot, 'assets/app-icon-source.png'),
      width: size, height: size, resizeMode: 'contain', backgroundColor: '#ffffff',
    });
    const inset = (1024 - size) / 2;
    await writeFile(path.join(projectRoot, 'assets', name),
      await compositeImagesAsync({ foreground, background, x: inset, y: inset }));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
